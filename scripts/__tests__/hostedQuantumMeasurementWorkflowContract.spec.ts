import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    chmodSync,
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';

import {
    assertHostedQuantumMeasurementWorkflow,
    HOSTED_QUANTUM_MEASUREMENT_TRIGGER_PATHS,
} from '../hostedQuantumMeasurementWorkflowContract';
import { wasmFreshnessTriggerPaths } from '../hostedWasmWorkflowContract';

type UnknownRecord = Record<string, unknown>;

const repositoryRoot = resolve(import.meta.dirname, '../..');
// The trusted delivery guard's restricted PATH omits standard system tool directories.
const runnerPath = [process.env.PATH, '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(':');
const document = parseDocument(
    readFileSync(resolve(repositoryRoot, '.github/workflows/quantum-measurements.yml'), 'utf8')
);
const workflow = document.toJS() as UnknownRecord;
const temporaryDirectories: string[] = [];

afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
    }
});

function record(value: unknown): UnknownRecord {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('Expected a mapping');
    }
    return value as UnknownRecord;
}

function createTemporaryDirectory(label: string): string {
    const directory = mkdtempSync(join(tmpdir(), `sourdaw-${label}-`));
    temporaryDirectories.push(directory);
    return directory;
}

function measurementJob(candidate: UnknownRecord): UnknownRecord {
    return record(record(candidate.jobs).measure);
}

function namedStep(candidate: UnknownRecord, name: string): UnknownRecord {
    const steps = measurementJob(candidate).steps;
    if (!Array.isArray(steps)) {
        throw new TypeError('Expected workflow steps');
    }
    const step = steps.map(record).find((entry) => entry.name === name);
    if (step === undefined) {
        throw new Error(`Missing step ${name}`);
    }
    return step;
}

function removeStep(candidate: UnknownRecord, name: string): void {
    const job = measurementJob(candidate);
    const steps = job.steps;
    if (!Array.isArray(steps)) {
        throw new TypeError('Expected workflow steps');
    }
    job.steps = steps.filter((step) => record(step).name !== name);
}

function runStep(
    candidate: UnknownRecord,
    name: string,
    cwd: string,
    environment: Readonly<Record<string, string>> = {}
) {
    return spawnSync('bash', ['-c', String(namedStep(candidate, name).run)], {
        cwd,
        encoding: 'utf8',
        env: {
            ...process.env,
            ...environment,
            PATH: runnerPath,
        },
    });
}

function runGit(directory: string, ...arguments_: string[]): string {
    const result = spawnSync('git', arguments_, {
        cwd: directory,
        encoding: 'utf8',
        env: { ...process.env, PATH: runnerPath },
    });
    if (result.status !== 0) {
        throw new Error(result.stderr);
    }
    return result.stdout.trim();
}

function createGitFixture(): { directory: string; head: string } {
    const directory = createTemporaryDirectory('quantum-source');
    runGit(directory, 'init', '--quiet');
    runGit(directory, 'config', 'user.name', 'Quantum Fixture');
    runGit(directory, 'config', 'user.email', 'quantum-fixture@example.invalid');
    writeFileSync(join(directory, 'tracked.txt'), 'clean\n');
    runGit(directory, 'add', 'tracked.txt');
    runGit(directory, 'commit', '--quiet', '-m', 'fixture');
    return { directory, head: runGit(directory, 'rev-parse', 'HEAD') };
}

function createMeasurementFixture(): { directory: string; runnerTemp: string; argumentsPath: string } {
    const directory = createTemporaryDirectory('quantum-measurement');
    const runnerTemp = join(directory, 'runner-temp');
    const argumentsPath = join(directory, 'arguments.json');
    const program = join(directory, 'crates/daw-dsp/benches/wasm/run.mjs');
    mkdirSync(dirname(program), { recursive: true });
    mkdirSync(runnerTemp);
    writeFileSync(
        program,
        `import { writeFileSync } from 'node:fs';
writeFileSync(process.env.ARGUMENTS_PATH, JSON.stringify(process.argv.slice(2)));
console.log('fixture measurement output');
if (process.env.MEASUREMENT_FIXTURE_FAILURE === 'true') process.exit(23);
`
    );
    return { directory, runnerTemp, argumentsPath };
}

function createAdmissionFixture(): { directory: string; callsPath: string } {
    const directory = createTemporaryDirectory('quantum-admission');
    const callsPath = join(directory, 'calls.txt');
    const program = join(directory, 'scripts/checkReleaseInventory.ts');
    mkdirSync(dirname(program), { recursive: true });
    writeFileSync(
        program,
        `import { appendFileSync } from 'node:fs';
export function assertGrandBouleMeasurementAdmission() {
    appendFileSync(process.env.CALLS_PATH, 'grand-boule\\n');
    if (process.env.FAIL_GATE === 'grand-boule') throw new Error('Grand Boule refusal');
}
`
    );
    return { directory, callsPath };
}

const artifactContents = {
    'crates/daw-dsp/benches/quantum-cost-table.json': '{"rows":[]}\n',
    'crates/daw-dsp/benches/quantum-cost-table.md': '# quantum\n',
    'quantum-measurement.log': 'measurement complete\n',
} as const;

const expectedArtifactHashes = {
    'crates/daw-dsp/benches/quantum-cost-table.json':
        '6c45288a5e9d1444ab024fac905b02495e73426d74e22544bbf867e5f4811680',
    'crates/daw-dsp/benches/quantum-cost-table.md': '4b5b64ce102ffa0a08910d39eceba759176afe26369b3c79e1192f072f3e4ba1',
    'quantum-measurement.log': '9ccfe17c9981f2ca75b2e812d88583c067628e3e204abd620f4cd792f8e21e7f',
    'receipt.json': 'd37cb917278b00bee547f4c207be62b6f6167896f87641ad6a657a19b61bad66',
} as const;

function createArtifactFixture(json: string = artifactContents['crates/daw-dsp/benches/quantum-cost-table.json']) {
    const directory = createTemporaryDirectory('quantum-artifact');
    const runnerTemp = join(directory, 'runner-temp');
    mkdirSync(runnerTemp);
    const contentsByPath = { ...artifactContents, 'crates/daw-dsp/benches/quantum-cost-table.json': json };
    for (const [relative, contents] of Object.entries(contentsByPath)) {
        const path = relative === 'quantum-measurement.log' ? join(runnerTemp, relative) : join(directory, relative);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, contents);
    }
    return { directory, runnerTemp, output: join(runnerTemp, 'qualified-quantum-measurement') };
}

function artifactEnvironment(fixture: ReturnType<typeof createArtifactFixture>): Record<string, string> {
    return {
        ARTIFACT_DIRECTORY: fixture.output,
        RUNNER_TEMP: fixture.runnerTemp,
        MEASUREMENT_REPOSITORY: 'owner/repository',
        MEASUREMENT_PR: '4061',
        MEASUREMENT_HEAD_SHA: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        MEASUREMENT_RUN_ID: '123',
        MEASUREMENT_RUN_ATTEMPT: '2',
    };
}

function listFiles(directory: string, prefix = '', skipGit = false): string[] {
    const entries = readdirSync(directory);
    const visible = entries.filter((name) => !(skipGit && prefix === '' && name === '.git'));
    const sorted = visible.sort();
    return sorted.flatMap((name) => {
        const relative = prefix ? join(prefix, name) : name;
        const entry = lstatSync(join(directory, name));
        return entry.isDirectory() ? listFiles(join(directory, name), relative, skipGit) : [relative];
    });
}

const SOURCE_WORKING_DIRECTORY_STEPS = [
    'Install dependencies',
    'Install Google Chrome',
    'Verify committed WASM artifacts',
    'Verify exact clean source',
    'Resolve pinned WASM toolchain',
    'Install the pinned Rust toolchain',
    'Add the WASM compilation target',
    'Install pinned wasm-pack',
    'Verify WASM artifact freshness',
    'Run full browser measurement',
    'Render measurement table',
    'Verify generated table',
    'Verify measurement admission',
    'Assemble qualified artifact',
] as const;

const ROOT_WORKING_DIRECTORY_STEPS = [
    'Checkout workflow control',
    'Checkout WASM freshness control',
    'Checkout source head',
    'Set up pnpm',
    'Set up Node',
    'Restore pinned Rust toolchain',
    'Upload qualified artifact',
] as const;

describe('WASM freshness shell selection', () => {
    it.each(['Resolve pinned WASM toolchain', 'Verify WASM artifact freshness'])(
        '%s uses the source checker when present and fails closed',
        (step) => {
            const workspace = createTemporaryDirectory('freshness-selector');
            const source = join(workspace, 'source');
            const control = join(workspace, 'control');
            const fallback = join(workspace, 'freshness-control/scripts');
            mkdirSync(source);
            mkdirSync(control);
            mkdirSync(fallback, { recursive: true });
            const calls = join(workspace, 'calls');
            writeFileSync(
                join(fallback, 'wasmFreshness.ts'),
                "require('node:fs').appendFileSync(process.env.CALLS, 'fallback\\n');\n"
            );
            for (const root of [source, control, join(workspace, 'freshness-control')]) {
                runGit(root, 'init', '--quiet');
                runGit(root, 'config', 'user.name', 'Fixture');
                runGit(root, 'config', 'user.email', 'fixture@example.invalid');
                writeFileSync(join(root, 'tracked'), 'fixture');
                runGit(root, 'add', '.');
                runGit(root, 'commit', '--quiet', '-m', 'baseline');
            }
            const base = runGit(control, 'rev-parse', 'HEAD');
            let head = runGit(source, 'rev-parse', 'HEAD');
            let workflowHead = runGit(join(workspace, 'freshness-control'), 'rev-parse', 'HEAD');
            const env = { BASE_SHA: base, HEAD_SHA: head, WORKFLOW_SHA: workflowHead, CALLS: calls };
            expect(runStep(workflow, step, source, { ...env, WORKFLOW_SHA: base }).status).not.toBe(0);
            expect(existsSync(calls)).toBe(false);
            writeFileSync(join(workspace, 'freshness-control', 'untracked'), 'dirty');
            expect(runStep(workflow, step, source, env).status).not.toBe(0);
            expect(existsSync(calls)).toBe(false);
            rmSync(join(workspace, 'freshness-control', 'untracked'));
            writeFileSync(join(source, 'untracked'), 'dirty');
            const dirtyFallback = runStep(workflow, step, source, env);
            expect(dirtyFallback.stderr).toContain('WASM freshness source checkout must be clean');
            expect(dirtyFallback.status).not.toBe(0);
            expect(existsSync(calls)).toBe(false);
            rmSync(join(source, 'untracked'));
            for (const [key, diagnostic] of [
                ['BASE_SHA', 'Base control checkout does not match event base'],
                ['HEAD_SHA', 'Source checkout does not match event head'],
            ] as const) {
                const wrong = runStep(workflow, step, source, { ...env, [key]: '0'.repeat(40) });
                expect(wrong.status).not.toBe(0);
                expect(wrong.stderr).toContain(diagnostic);
                expect(existsSync(calls)).toBe(false);
            }
            expect(runStep(workflow, step, source, env).status).toBe(0);
            expect(readFileSync(calls, 'utf8')).toBe('fallback\n');
            rmSync(join(fallback, 'wasmFreshness.ts'));
            runGit(join(workspace, 'freshness-control'), 'add', '-A');
            runGit(join(workspace, 'freshness-control'), 'commit', '--quiet', '-m', 'remove checker');
            workflowHead = runGit(join(workspace, 'freshness-control'), 'rev-parse', 'HEAD');
            env.WORKFLOW_SHA = workflowHead;
            const missing = runStep(workflow, step, source, env);
            expect(missing.status).not.toBe(0);
            expect(missing.stderr).toContain(`WASM freshness checker missing from workflow revision ${workflowHead}`);

            mkdirSync(join(source, 'scripts'));
            writeFileSync(
                join(source, 'scripts/wasmFreshness.ts'),
                "require('node:fs').appendFileSync(process.env.CALLS, 'source\\n');\n"
            );
            runGit(source, 'add', '.');
            runGit(source, 'commit', '--quiet', '-m', 'source checker');
            head = runGit(source, 'rev-parse', 'HEAD');
            for (const [key, diagnostic] of [
                ['BASE_SHA', 'Base control checkout does not match event base'],
                ['HEAD_SHA', 'Source checkout does not match event head'],
            ] as const) {
                const wrong = runStep(workflow, step, source, { ...env, HEAD_SHA: head, [key]: '0'.repeat(40) });
                expect(wrong.status).not.toBe(0);
                expect(wrong.stderr).toContain(diagnostic);
                expect(readFileSync(calls, 'utf8')).toBe('fallback\n');
            }
            expect(runStep(workflow, step, source, { ...env, HEAD_SHA: head, WORKFLOW_SHA: base }).status).not.toBe(0);
            writeFileSync(join(workspace, 'freshness-control', 'untracked'), 'dirty');
            expect(runStep(workflow, step, source, { ...env, HEAD_SHA: head }).status).not.toBe(0);
            rmSync(join(workspace, 'freshness-control', 'untracked'));
            writeFileSync(join(workspace, 'freshness-control', 'tracked'), 'dirty');
            expect(runStep(workflow, step, source, { ...env, HEAD_SHA: head }).status).not.toBe(0);
            writeFileSync(join(workspace, 'freshness-control', 'tracked'), 'fixture');
            writeFileSync(join(source, 'untracked'), 'dirty');
            const dirtySource = runStep(workflow, step, source, { ...env, HEAD_SHA: head });
            expect(dirtySource.stderr).toContain('WASM freshness source checkout must be clean');
            expect(dirtySource.status).not.toBe(0);
            expect(readFileSync(calls, 'utf8')).toBe('fallback\n');
            rmSync(join(source, 'untracked'));
            expect(runStep(workflow, step, source, { ...env, HEAD_SHA: head }).status).toBe(0);
            expect(readFileSync(calls, 'utf8')).toBe('fallback\nsource\n');
            writeFileSync(join(source, 'scripts/wasmFreshness.ts'), 'process.exit(23);\n');
            runGit(source, 'add', '-A');
            runGit(source, 'commit', '--quiet', '-m', 'failing checker');
            head = runGit(source, 'rev-parse', 'HEAD');
            expect(runStep(workflow, step, source, { ...env, HEAD_SHA: head }).status).toBe(23);
            expect(readFileSync(calls, 'utf8')).toBe('fallback\nsource\n');
        }
    );
});

describe('hosted quantum measurement workflow contract', () => {
    it('qualifies a complete exact-head browser measurement on an unprivileged standard runner', () => {
        expect(document.errors).toEqual([]);
        expect(() => assertHostedQuantumMeasurementWorkflow(workflow)).not.toThrow();
    });

    it('executes exact clean-source admission and refuses wrong, dirty, or nested source state', () => {
        const fixture = createGitFixture();
        expect(
            runStep(workflow, 'Verify exact clean source', fixture.directory, {
                MEASUREMENT_HEAD_SHA: fixture.head,
            }).status
        ).toBe(0);

        expect(
            runStep(workflow, 'Verify exact clean source', fixture.directory, {
                MEASUREMENT_HEAD_SHA: '0000000000000000000000000000000000000000',
            }).status
        ).not.toBe(0);

        writeFileSync(join(fixture.directory, 'tracked.txt'), 'dirty\n');
        expect(
            runStep(workflow, 'Verify exact clean source', fixture.directory, {
                MEASUREMENT_HEAD_SHA: fixture.head,
            }).status
        ).not.toBe(0);
        runGit(fixture.directory, 'checkout', '--', 'tracked.txt');

        const nested = join(fixture.directory, 'nested');
        mkdirSync(nested);
        expect(
            runStep(workflow, 'Verify exact clean source', nested, { MEASUREMENT_HEAD_SHA: fixture.head }).status
        ).not.toBe(0);
    });

    it('runs only the full default measurement and propagates producer failure through tee', () => {
        const fixture = createMeasurementFixture();
        const environment = { RUNNER_TEMP: fixture.runnerTemp, ARGUMENTS_PATH: fixture.argumentsPath };
        const passed = runStep(workflow, 'Run full browser measurement', fixture.directory, environment);
        expect(passed.status).toBe(0);
        expect(JSON.parse(readFileSync(fixture.argumentsPath, 'utf8'))).toEqual([
            '--json',
            'crates/daw-dsp/benches/quantum-cost-table.json',
        ]);
        expect(readFileSync(join(fixture.runnerTemp, 'quantum-measurement.log'), 'utf8')).toBe(
            'fixture measurement output\n'
        );

        const failed = runStep(workflow, 'Run full browser measurement', fixture.directory, {
            ...environment,
            MEASUREMENT_FIXTURE_FAILURE: 'true',
        });
        expect(failed.status).toBe(23);

        for (const override of [' --measure 1', ' --devices scoring']) {
            const mutant = structuredClone(workflow);
            const measurement = namedStep(mutant, 'Run full browser measurement');
            measurement.run = String(measurement.run).replace(' 2>&1 |', `${override} 2>&1 |`);
            expect(() => assertHostedQuantumMeasurementWorkflow(mutant)).toThrow('full default measurement');
        }
    });

    it('rebuilds and compares committed WASM with the source before measuring it', () => {
        const stepNames = (measurementJob(workflow).steps as unknown[]).map((step) => String(record(step).name));
        const admission = stepNames.indexOf('Verify WASM artifact freshness');
        expect(admission).toBeGreaterThan(stepNames.indexOf('Verify exact clean source'));
        expect(admission).toBeLessThan(stepNames.indexOf('Run full browser measurement'));

        const withoutFreshness = structuredClone(workflow);
        removeStep(withoutFreshness, 'Verify WASM artifact freshness');
        expect(() => assertHostedQuantumMeasurementWorkflow(withoutFreshness)).toThrow('complete ordered measurement');

        const integrityOnly = structuredClone(workflow);
        namedStep(integrityOnly, 'Verify WASM artifact freshness').run = 'pnpm wasm:verify';
        expect(() => assertHostedQuantumMeasurementWorkflow(integrityOnly)).toThrow(
            'exact WASM freshness check selector'
        );

        const wrongBase = structuredClone(workflow);
        record(namedStep(wrongBase, 'Verify WASM artifact freshness').env).BASE_SHA = '${{ github.sha }}';
        expect(() => assertHostedQuantumMeasurementWorkflow(wrongBase)).toThrow(
            'exact revisions for WASM freshness admission'
        );

        const unpinnedToolchain = structuredClone(workflow);
        record(namedStep(unpinnedToolchain, 'Install pinned wasm-pack').env).WASM_PACK_VERSION = 'latest';
        expect(() => assertHostedQuantumMeasurementWorkflow(unpinnedToolchain)).toThrow('pinned wasm-pack version');
    });

    it('executes the Grand Boule measurement admission gate and propagates its refusal', () => {
        for (const failingGate of ['', 'grand-boule']) {
            const fixture = createAdmissionFixture();
            const result = runStep(workflow, 'Verify measurement admission', fixture.directory, {
                CALLS_PATH: fixture.callsPath,
                FAIL_GATE: failingGate,
            });
            expect(result.status).toBe(failingGate === '' ? 0 : 1);
            expect(readFileSync(fixture.callsPath, 'utf8')).toBe('grand-boule\n');
        }

        const earlyExit = structuredClone(workflow);
        const admission = namedStep(earlyExit, 'Verify measurement admission');
        admission.run = String(admission.run).replace(
            'const root = process.cwd();',
            'process.exit(0);\nconst root = process.cwd();'
        );
        expect(() => assertHostedQuantumMeasurementWorkflow(earlyExit)).toThrow('measurement admission gate');

        const skippedGate = structuredClone(workflow);
        namedStep(skippedGate, 'Verify measurement admission').run = String(
            namedStep(skippedGate, 'Verify measurement admission').run
        ).replace('assertGrandBouleMeasurementAdmission(root);', '');
        expect(() => assertHostedQuantumMeasurementWorkflow(skippedGate)).toThrow('measurement admission gate');
    });

    it('assembles only fresh regular members with exact hashes and a bounded receipt', () => {
        const fixture = createArtifactFixture();
        const result = runStep(
            workflow,
            'Assemble qualified artifact',
            fixture.directory,
            artifactEnvironment(fixture)
        );
        expect(result.status).toBe(0);
        expect(listFiles(fixture.output)).toEqual([
            'crates/daw-dsp/benches/quantum-cost-table.json',
            'crates/daw-dsp/benches/quantum-cost-table.md',
            'quantum-measurement.log',
            'receipt.json',
        ]);
        for (const relative of listFiles(fixture.output)) {
            const entry = lstatSync(join(fixture.output, relative));
            expect(entry.isFile()).toBe(true);
            expect(entry.isSymbolicLink()).toBe(false);
        }
        const receiptText = readFileSync(join(fixture.output, 'receipt.json'), 'utf8');
        expect(JSON.parse(receiptText)).toEqual({
            version: 1,
            repository: 'owner/repository',
            pullRequest: 4061,
            headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            runId: '123',
            runAttempt: 2,
            files: {
                'crates/daw-dsp/benches/quantum-cost-table.json': `sha256:${expectedArtifactHashes['crates/daw-dsp/benches/quantum-cost-table.json']}`,
                'crates/daw-dsp/benches/quantum-cost-table.md': `sha256:${expectedArtifactHashes['crates/daw-dsp/benches/quantum-cost-table.md']}`,
                'quantum-measurement.log': `sha256:${expectedArtifactHashes['quantum-measurement.log']}`,
            },
        });
        expect(
            Object.fromEntries(
                listFiles(fixture.output).map((relative) => [
                    relative,
                    createHash('sha256')
                        .update(readFileSync(join(fixture.output, relative)))
                        .digest('hex'),
                ])
            )
        ).toEqual(expectedArtifactHashes);
    });

    it('refuses existing output, symlink output, and oversized qualified data', () => {
        const extra = createArtifactFixture();
        mkdirSync(extra.output);
        const extraPath = join(extra.output, 'extra.bin');
        writeFileSync(extraPath, Buffer.alloc(12 * 1024 * 1024));
        expect(
            runStep(workflow, 'Assemble qualified artifact', extra.directory, artifactEnvironment(extra)).status
        ).not.toBe(0);
        expect(lstatSync(extraPath).size).toBe(12 * 1024 * 1024);

        const symlink = createArtifactFixture();
        const symlinkTarget = join(symlink.runnerTemp, 'symlink-target');
        mkdirSync(symlinkTarget);
        symlinkSync(symlinkTarget, symlink.output, 'dir');
        expect(
            runStep(workflow, 'Assemble qualified artifact', symlink.directory, artifactEnvironment(symlink)).status
        ).not.toBe(0);
        expect(readdirSync(symlinkTarget)).toEqual([]);

        const oversized = createArtifactFixture('x'.repeat(11 * 1024 * 1024));
        expect(
            runStep(workflow, 'Assemble qualified artifact', oversized.directory, artifactEnvironment(oversized)).status
        ).not.toBe(0);

        const reusedDirectory = structuredClone(workflow);
        namedStep(reusedDirectory, 'Assemble qualified artifact').run = String(
            namedStep(reusedDirectory, 'Assemble qualified artifact').run
        ).replace('mkdirSync(output);', 'mkdirSync(output, { recursive: true });');
        expect(() => assertHostedQuantumMeasurementWorkflow(reusedDirectory)).toThrow('bounded data members');

        const removedBound = structuredClone(workflow);
        namedStep(removedBound, 'Assemble qualified artifact').run = String(
            namedStep(removedBound, 'Assemble qualified artifact').run
        ).replace('if (totalBytes > 10 * 1024 * 1024)', 'if (false)');
        expect(() => assertHostedQuantumMeasurementWorkflow(removedBound)).toThrow('bounded data members');
    });

    it('rejects structural authority and admission mutations', () => {
        const oldBootstrap = structuredClone(workflow);
        namedStep(oldBootstrap, 'Set up pnpm').uses = 'pnpm/action-setup@0977fd99725f1db4007ccb2928dbb4e90d06cc86';
        expect(() => assertHostedQuantumMeasurementWorkflow(oldBootstrap)).toThrow('verified native pnpm');

        for (const uses of ['./.github/actions/setup-pnpm', './source/.github/actions/setup-pnpm']) {
            const untrustedAction = structuredClone(workflow);
            namedStep(untrustedAction, 'Set up pnpm').uses = uses;
            expect(() => assertHostedQuantumMeasurementWorkflow(untrustedAction)).toThrow(
                'verified native pnpm action from base control'
            );
        }

        const missingManifest = structuredClone(workflow);
        delete namedStep(missingManifest, 'Set up pnpm').with;
        expect(() => assertHostedQuantumMeasurementWorkflow(missingManifest)).toThrow(
            'source pnpm manifest selection for base control'
        );

        const controlManifest = structuredClone(workflow);
        record(namedStep(controlManifest, 'Set up pnpm').with).package_json_file = 'control/package.json';
        expect(() => assertHostedQuantumMeasurementWorkflow(controlManifest)).toThrow(
            'source pnpm manifest selection for base control'
        );

        for (const ref of [
            '${{ github.event.pull_request.head.sha }}',
            '${{ github.workflow_sha }}',
            '${{ github.sha }}',
        ]) {
            const wrongControlRef = structuredClone(workflow);
            record(namedStep(wrongControlRef, 'Checkout workflow control').with).ref = ref;
            expect(() => assertHostedQuantumMeasurementWorkflow(wrongControlRef)).toThrow(
                'sparse base-branch workflow control checkout'
            );
        }

        const controlWithMutations: Array<(withInput: UnknownRecord) => void> = [
            (withInput) => {
                delete withInput['persist-credentials'];
            },
            (withInput) => {
                delete withInput['sparse-checkout'];
            },
            (withInput) => {
                withInput['sparse-checkout'] = '/.github/actions/setup-pnpm/**\n';
            },
            (withInput) => {
                withInput['sparse-checkout-cone-mode'] = true;
            },
            (withInput) => {
                withInput['fetch-depth'] = 0;
            },
            (withInput) => {
                withInput.path = 'source';
            },
        ];
        for (const mutate of controlWithMutations) {
            const mutant = structuredClone(workflow);
            mutate(record(namedStep(mutant, 'Checkout workflow control').with));
            expect(() => assertHostedQuantumMeasurementWorkflow(mutant)).toThrow(
                'sparse base-branch workflow control checkout'
            );
        }

        const missingSourcePath = structuredClone(workflow);
        delete record(namedStep(missingSourcePath, 'Checkout source head').with).path;
        expect(() => assertHostedQuantumMeasurementWorkflow(missingSourcePath)).toThrow('exact PR head');

        const wrongHead = structuredClone(workflow);
        record(namedStep(wrongHead, 'Checkout source head').with).ref = '${{ github.sha }}';
        expect(() => assertHostedQuantumMeasurementWorkflow(wrongHead)).toThrow('exact PR head');

        for (const stepName of SOURCE_WORKING_DIRECTORY_STEPS) {
            for (const workingDirectory of [undefined, 'control'] as const) {
                const mutant = structuredClone(workflow);
                const step = namedStep(mutant, stepName);
                if (workingDirectory === undefined) {
                    delete step['working-directory'];
                } else {
                    step['working-directory'] = workingDirectory;
                }
                expect(() => assertHostedQuantumMeasurementWorkflow(mutant)).toThrow(
                    `working-directory: source on ${stepName}`
                );
            }
        }

        for (const stepName of ROOT_WORKING_DIRECTORY_STEPS) {
            const mutant = structuredClone(workflow);
            namedStep(mutant, stepName)['working-directory'] = 'source';
            expect(() => assertHostedQuantumMeasurementWorkflow(mutant)).toThrow(`no working-directory on ${stepName}`);
        }

        const removedMeasurement = structuredClone(workflow);
        removeStep(removedMeasurement, 'Run full browser measurement');
        expect(() => assertHostedQuantumMeasurementWorkflow(removedMeasurement)).toThrow(
            'complete ordered measurement'
        );

        const missingCensusPath = structuredClone(workflow);
        const trigger = record(record(missingCensusPath.on).pull_request);
        trigger.paths = (trigger.paths as unknown[]).filter((path) => path !== 'crates/daw-dsp/src/grand_boule/**');
        expect(() => assertHostedQuantumMeasurementWorkflow(missingCensusPath)).toThrow('source-complete');

        const privileged = structuredClone(workflow);
        privileged.on = { pull_request_target: {} };
        expect(() => assertHostedQuantumMeasurementWorkflow(privileged)).toThrow('pull-request trigger');

        const chromium = structuredClone(workflow);
        namedStep(chromium, 'Install Google Chrome').run = 'pnpm exec playwright install chromium';
        expect(() => assertHostedQuantumMeasurementWorkflow(chromium)).toThrow('Google Chrome');

        const wrongUpload = structuredClone(workflow);
        record(namedStep(wrongUpload, 'Upload qualified artifact').with).path = '.';
        expect(() => assertHostedQuantumMeasurementWorkflow(wrongUpload)).toThrow('qualified artifact upload');
    });

    it('bootstraps pnpm from sparse base control even when the PR source head has no .github/actions directory', () => {
        const root = realpathSync(createTemporaryDirectory('quantum-control-bootstrap'));
        const remote = join(root, 'remote');
        const workspace = join(root, 'workspace');
        const controlDirectory = join(workspace, 'control');
        const sourceDirectory = join(workspace, 'source');
        const dest = join(root, 'tools');
        mkdirSync(remote);
        mkdirSync(workspace);
        mkdirSync(dest, { mode: 0o755 });
        chmodSync(dest, 0o755);

        const bootstrapFiles = [
            '.github/actions/setup-pnpm/action.yml',
            '.github/actions/setup-pnpm/bootstrap/package.json',
            '.github/actions/setup-pnpm/bootstrap/package-lock.json',
            'scripts/setupPnpm.ts',
        ] as const;

        runGit(remote, 'init', '--quiet');
        runGit(remote, 'config', 'user.name', 'Quantum Fixture');
        runGit(remote, 'config', 'user.email', 'quantum-fixture@example.invalid');
        for (const relative of bootstrapFiles) {
            const destination = join(remote, relative);
            mkdirSync(dirname(destination), { recursive: true });
            copyFileSync(resolve(repositoryRoot, relative), destination);
        }
        writeFileSync(join(remote, 'package.json'), JSON.stringify({ packageManager: 'pnpm@12.17.0' }));
        writeFileSync(join(remote, 'other.txt'), 'unrelated\n');
        runGit(remote, 'add', '.');
        runGit(remote, 'commit', '--quiet', '-m', 'base');
        const baseSha = runGit(remote, 'rev-parse', 'HEAD');

        runGit(remote, 'checkout', '--quiet', '-b', 'older-pr-head');
        runGit(remote, 'rm', '-r', '--quiet', '.github/actions', 'scripts/setupPnpm.ts', 'other.txt');
        writeFileSync(join(remote, 'package.json'), JSON.stringify({ packageManager: 'pnpm@12.18.0' }));
        runGit(remote, 'add', 'package.json');
        runGit(remote, 'commit', '--quiet', '-m', 'older pr head without actions');
        const headSha = runGit(remote, 'rev-parse', 'HEAD');

        const controlCheckout = record(namedStep(workflow, 'Checkout workflow control').with);
        const sparsePatterns = String(controlCheckout['sparse-checkout'])
            .split('\n')
            .filter((line) => line.length > 0);
        const pnpmStep = namedStep(workflow, 'Set up pnpm');
        const actionPath = String(pnpmStep.uses);
        const packageJsonFile = String(record(pnpmStep.with).package_json_file);

        runGit(workspace, 'clone', '--no-checkout', '--quiet', remote, controlDirectory);
        runGit(controlDirectory, 'sparse-checkout', 'set', '--no-cone', ...sparsePatterns);
        runGit(controlDirectory, 'checkout', '--quiet', baseSha);

        runGit(workspace, 'clone', '--quiet', remote, sourceDirectory);
        runGit(sourceDirectory, 'checkout', '--quiet', headSha);

        expect(listFiles(controlDirectory, '', true)).toEqual([...bootstrapFiles].sort());
        expect(existsSync(join(controlDirectory, 'package.json'))).toBe(false);
        expect(existsSync(join(controlDirectory, 'other.txt'))).toBe(false);
        expect(existsSync(join(sourceDirectory, '.github/actions'))).toBe(false);

        const scriptPath = resolve(workspace, actionPath, '../../../scripts/setupPnpm.ts');
        expect(scriptPath).toBe(join(controlDirectory, 'scripts/setupPnpm.ts'));

        const prepareCheck = spawnSync(process.execPath, [scriptPath, '--prepare-node'], {
            cwd: workspace,
            encoding: 'utf8',
            env: { ...process.env, GITHUB_ACTIONS: 'false' },
        });
        expect(prepareCheck.status).not.toBe(0);
        expect(prepareCheck.stderr).toContain('Node preparation is restricted to the CI action');

        const env: NodeJS.ProcessEnv = {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
        };
        for (const name of ['GITHUB_PATH', 'GITHUB_ENV', 'GITHUB_OUTPUT']) {
            env[name] = join(root, name);
            writeFileSync(env[name], '');
        }

        const runnerScript = join(root, 'run-setup-pnpm.mjs');
        writeFileSync(
            runnerScript,
            `import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

function nativeBytes(platform) {
    const bytes = Buffer.alloc(256);
    if (platform === 'win32') {
        bytes.write('MZ');
        bytes.writeUInt32LE(128, 60);
        bytes.write('PE\\0\\0', 128);
        bytes.writeUInt16LE(process.arch === 'arm64' ? 0xaa64 : 0x8664, 132);
    } else if (platform === 'darwin') {
        bytes.writeUInt32LE(0xfeedfacf);
        bytes.writeUInt32LE(process.arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
    } else {
        bytes.write('\\x7FELF');
        bytes[4] = 2;
        bytes[5] = 1;
        bytes.writeUInt16LE(process.arch === 'arm64' ? 183 : 62, 18);
    }
    return bytes;
}

if (process.platform !== 'win32') process.umask(0o022);
const { setupPnpm } = await import(pathToFileURL(${JSON.stringify(scriptPath)}).href);
const result = setupPnpm({
    workspace: ${JSON.stringify(workspace)},
    manifest: ${JSON.stringify(packageJsonFile)},
    dest: ${JSON.stringify(dest)},
    env: ${JSON.stringify(env)},
    node: process.execPath,
    run: (_file, args, options) => {
        if (args.includes('--eval')) {
            const home = options.env.PNPM_HOME;
            if (!home) {
                throw new Error('Fixture requires an isolated pnpm home');
            }
            const platform = args.at(-1)?.endsWith('.exe') ? 'win32' : process.platform;
            const installedTarget = join(home, 'bin', platform === 'win32' ? 'pnpm.exe' : 'pnpm');
            mkdirSync(dirname(installedTarget), { recursive: true });
            writeFileSync(installedTarget, nativeBytes(platform), { mode: 0o755 });
        }
        return { status: 0, stdout: args.includes('--version') ? '12.18.0\\n' : '' };
    },
});
process.stdout.write(JSON.stringify(result));
`
        );
        const setupRun = spawnSync(process.execPath, [runnerScript], {
            cwd: workspace,
            encoding: 'utf8',
            timeout: 10_000,
        });
        expect(setupRun.error, setupRun.stderr).toBeUndefined();
        expect(setupRun.status, setupRun.stderr).toBe(0);
        const parsed = record(JSON.parse(setupRun.stdout));
        if (typeof parsed.bin !== 'string' || typeof parsed.dest !== 'string' || typeof parsed.version !== 'string') {
            throw new TypeError('Expected string bin, dest, and version from setupPnpm');
        }
        const result = { bin: parsed.bin, dest: parsed.dest, version: parsed.version };

        expect(result.version).toBe('12.18.0');
        expect(readFileSync(join(dest, 'bootstrap/package.json'))).toEqual(
            readFileSync(resolve(repositoryRoot, '.github/actions/setup-pnpm/bootstrap/package.json'))
        );
        expect(readFileSync(join(dest, 'bootstrap/package-lock.json'))).toEqual(
            readFileSync(resolve(repositoryRoot, '.github/actions/setup-pnpm/bootstrap/package-lock.json'))
        );
        expect(readFileSync(env.GITHUB_PATH!, 'utf8')).toBe(`${result.bin}\n`);
        expect(readFileSync(env.GITHUB_ENV!, 'utf8')).toBe(`PNPM_HOME=${join(dest, 'runtime')}\n`);
        expect(readFileSync(env.GITHUB_OUTPUT!, 'utf8')).toBe(`dest=${dest}\nbin_dest=${result.bin}\n`);

        expect(
            runStep(workflow, 'Verify exact clean source', sourceDirectory, {
                MEASUREMENT_HEAD_SHA: headSha,
            }).status
        ).toBe(0);
        expect(
            runStep(workflow, 'Verify exact clean source', sourceDirectory, {
                MEASUREMENT_HEAD_SHA: baseSha,
            }).status
        ).not.toBe(0);
        writeFileSync(join(sourceDirectory, 'package.json'), 'dirty\n');
        expect(
            runStep(workflow, 'Verify exact clean source', sourceDirectory, {
                MEASUREMENT_HEAD_SHA: headSha,
            }).status
        ).not.toBe(0);
    });

    it('pins one bounded, filtered, forced root Chrome transaction', () => {
        const command =
            'sudo env "PATH=$PATH" bash scripts/aptWithoutMicrosoftFeed.sh --deadline 5m -- node_modules/.bin/playwright install --force chrome';
        const rewrite = (change: (run: string) => string): UnknownRecord => {
            const clone = structuredClone(workflow);
            const step = namedStep(clone, 'Install Google Chrome');
            step.run = change(String(step.run));
            return clone;
        };
        expect(namedStep(workflow, 'Install Google Chrome').run).toBe(`${command}\n`);
        expect(() =>
            assertHostedQuantumMeasurementWorkflow(rewrite((run) => run.replace('--force chrome', 'chrome')))
        ).toThrow('the forced Google Chrome install');
        expect(() =>
            assertHostedQuantumMeasurementWorkflow(
                rewrite((run) => run.replace('bash scripts/aptWithoutMicrosoftFeed.sh ', ''))
            )
        ).toThrow('Google Chrome install through the Microsoft apt feed filter');
        expect(() =>
            assertHostedQuantumMeasurementWorkflow(
                rewrite((run) => run.replace('--deadline 5m --', '--deadline 50m --'))
            )
        ).toThrow('Google Chrome install through the Microsoft apt feed filter');
        expect(() => assertHostedQuantumMeasurementWorkflow(rewrite((run) => `${run}${command}\n`))).toThrow(
            'the complete single Google Chrome transaction'
        );
        const noLimit = structuredClone(workflow);
        delete namedStep(noLimit, 'Install Google Chrome')['timeout-minutes'];
        expect(() => assertHostedQuantumMeasurementWorkflow(noLimit)).toThrow('above its one timed-out transaction');
        const noJobLimit = structuredClone(workflow);
        delete measurementJob(noJobLimit)['timeout-minutes'];
        expect(() => assertHostedQuantumMeasurementWorkflow(noJobLimit)).toThrow(
            'a job limit that holds one bounded Google Chrome transaction'
        );
    });

    it('tracks the complete census, runtime, and producer contract inputs', () => {
        expect(HOSTED_QUANTUM_MEASUREMENT_TRIGGER_PATHS).toEqual(
            expect.arrayContaining([
                'crates/daw-dsp/benches/wasm/deviceRecipes.js',
                'crates/daw-dsp/src/grand_boule/**',
                'crates/daw-dsp/src/primitives/**',
                'public/wasm/daw-dsp/daw_dsp_bg.wasm',
                'public/wasm/proof-chamber/proof_chamber_bg.wasm',
                'public/wasm/scoring/scoring_bg.wasm',
                'src/modules/AudioEngine/wasm/daw_dsp.js',
                'src/modules/AudioEngine/wasm/proof_chamber.js',
                'src/modules/AudioEngine/wasm/scoring.js',
                '.github/workflows/quantum-measurements.yml',
                'scripts/aptWithoutMicrosoftFeed.sh',
                'scripts/hostedQuantumMeasurementWorkflowContract.ts',
                'scripts/quantumMeasurementCalibration.ts',
            ])
        );
        expect(HOSTED_QUANTUM_MEASUREMENT_TRIGGER_PATHS).toEqual(expect.arrayContaining(wasmFreshnessTriggerPaths()));
        expect(new Set(HOSTED_QUANTUM_MEASUREMENT_TRIGGER_PATHS).size).toBe(
            HOSTED_QUANTUM_MEASUREMENT_TRIGGER_PATHS.length
        );
    });
});
