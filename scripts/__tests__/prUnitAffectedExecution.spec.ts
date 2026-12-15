import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { expect, it } from 'vitest';

import { PR_UNIT_COVERAGE_SHARD_ENV, PR_UNIT_COVERAGE_SOURCE_HEAD_ENV } from '../prUnitCoverageSequencer';
import { unitCoverageShardCount } from '../unitCoveragePaths';

const repository = resolve('.');
const agent = 'src/modules/AiRuntime/__tests__/agentSystemAcceptance.spec.ts';
const source = 'src/utils/witness.ts';
const production = `
export function witness(): number { return 1; }
export function ordinaryWitness(): boolean { return true; }
`;
const testBody = `
    record('affected');
    expect(process.env.${PR_UNIT_COVERAGE_SOURCE_HEAD_ENV}).toBe('');
    expect(witness()).toBe(1);
`;
const affectedSpec = `
import { appendFileSync } from 'node:fs';
import { witness } from '../utils/witness';

function record(label: string): void {
    appendFileSync(process.env.UNIT_TEST_JOURNAL!, label + '\\n');
}

it('checks the edited expectation', () => {${testBody}});
it('runs the remaining case', () => {
    record('affected-second');
    expect(witness()).toBe(1);
});
`;

function write(root: string, path: string, data: string): void {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), data);
}

function gitFrom(root: string): (args: string[]) => string {
    return (args) =>
        execFileSync(
            'git',
            [
                '-c',
                'user.name=Unit Coverage Fixture',
                '-c',
                'user.email=unit-fixture@example.invalid',
                '-c',
                'commit.gpgsign=false',
                ...args,
            ],
            {
                cwd: root,
                env: {
                    PATH: process.env.PATH,
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_CONFIG_GLOBAL: '/dev/null',
                },
                encoding: 'utf8',
            }
        ).trim();
}

function fixture(directory: string) {
    const root = join(directory, 'checkout');
    mkdirSync(root);
    write(root, '.gitignore', 'node_modules/\n.tanstack/\n');
    write(root, source, production);
    write(root, 'src/setupTests.ts', 'export {};\n');
    write(root, 'scripts/vitestProgressSetup.ts', 'export {};\n');
    write(root, agent, "it('reserves the Agent slot', () => expect(true).toBe(true));\n");
    const candidates = Array.from({ length: unitCoverageShardCount * 8 }, (_, index) => {
        const name = `ordinary-${index}`;
        const path = `src/__tests__/${name}.spec.ts`;
        const hash = createHash('sha1').update(`/${path}`).digest('hex');
        return { name, path, hash };
    }).sort((left, right) => left.hash.localeCompare(right.hash));
    const affected = candidates.shift();
    if (!affected) {
        throw new Error('unit fixture needs an affected file');
    }
    const affectedPath = affected.path;
    for (const { name, path } of candidates) {
        write(
            root,
            path,
            `
import { appendFileSync } from 'node:fs';
import { ordinaryWitness } from '../utils/witness';

it('keeps its original shard membership', async () => {
    appendFileSync(process.env.UNIT_TEST_JOURNAL!, '${name}\\n');
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(ordinaryWitness()).toBe(true);
});
// Larger than the changed spec, so Vitest sorts this first without priority.
${'/'.repeat(500)}
`
        );
    }
    write(root, affectedPath, affectedSpec);
    const git = gitFrom(root);
    git(['init', '--quiet']);
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'baseline']);
    const base = git(['rev-parse', 'HEAD']);
    write(root, 'base-only.txt', 'The first parent advanced after the candidate forked.\n');
    git(['add', 'base-only.txt']);
    git(['commit', '--quiet', '-m', 'advance first parent']);
    const firstParent = git(['rev-parse', 'HEAD']);

    function merge(label: string, editedBody: string, mixed = false): string {
        git(['switch', '--quiet', '--detach', base]);
        git(['switch', '--quiet', '-c', label]);
        write(root, affectedPath, affectedSpec.replace(testBody, editedBody));
        if (mixed) {
            write(root, source, production.replace('return 1;', 'return 1 + 0;'));
        }
        git(['add', '.']);
        git(['commit', '--quiet', '-m', label]);
        git(['switch', '--quiet', '--detach', firstParent]);
        git(['merge', '--quiet', '--no-ff', '--no-edit', label]);
        return git(['rev-parse', 'HEAD']);
    }

    function run(label: string, head: string) {
        const journal = join(directory, `${label}.log`);
        const coverage = join(directory, `${label}-coverage`);
        const start = performance.now();
        const result = spawnSync(
            process.execPath,
            [
                'scripts/runVitestZeroTestGuard.ts',
                `--root=${root}`,
                `--config=${join(repository, 'vite.config.ts')}`,
                '--environment=node',
                '--no-cache',
                `--shard=1/${unitCoverageShardCount}`,
                '--coverage',
                '--coverage.provider=istanbul',
                '--coverage.reporter=json',
                `--coverage.reportsDirectory=${coverage}`,
            ],
            {
                cwd: repository,
                env: {
                    ...process.env,
                    CI: 'true',
                    VITEST_MAX_WORKERS: '2',
                    [PR_UNIT_COVERAGE_SHARD_ENV]: '1',
                    [PR_UNIT_COVERAGE_SOURCE_HEAD_ENV]: head,
                    UNIT_TEST_JOURNAL: journal,
                    SOURDAW_VITEST_DIAGNOSTICS_DIR: join(directory, 'progress'),
                },
                encoding: 'utf8',
                timeout: 20_000,
            }
        );
        const output = result.stdout + result.stderr;
        expect(result.error, output).toBeUndefined();
        expect(result.signal, output).toBeNull();
        expect(result.status, output).not.toBeNull();
        const executed = readFileSync(journal, 'utf8').trim().split('\n');
        const files = new Set(executed.filter((name) => name !== 'affected-second'));
        return {
            executed,
            files,
            output,
            status: result.status,
            coverage,
            elapsedMs: Math.round(performance.now() - start),
        };
    }

    return { root, merge, run };
}

it('fails early on an affected assertion and preserves the full passing shard and its Istanbul report', () => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'pr-unit-affected-'));
    try {
        const { root, merge, run } = fixture(directory);
        const failingBody = testBody.replace('toBe(1)', 'toBe(2)');
        const failingHead = merge('failing-body', failingBody);
        const baseline = run('malformed-head', 'malformed');
        expect(baseline.status, baseline.output).toBe(1);
        expect(baseline.executed).toContain('affected-second');
        expect(baseline.output).not.toContain('with bail enabled');
        expect(baseline.executed.filter((name) => name.startsWith('ordinary-')).length).toBeGreaterThan(4);

        const failing = run('admitted-failure', failingHead);
        expect(failing.status, failing.output).toBe(1);
        expect(failing.output).toContain('expected 1 to be 2');
        expect(failing.executed).toContain('affected');
        expect(failing.executed).not.toContain('affected-second');
        // Sorting after all ordinary specs could still leave one ordinary fork in flight.
        expect(failing.files.size).toBeLessThanOrEqual(baseline.files.size - 2);
        expect(failing.output).toContain('with bail enabled');

        const passing = run('passing', merge('passing-body', testBody.replace('toBe(1)', 'toBeGreaterThan(0)')));
        expect(passing.status, passing.output).toBe(0);
        expect(passing.executed.toSorted()).toEqual(baseline.executed.toSorted());
        const report: unknown = JSON.parse(readFileSync(join(passing.coverage, 'coverage-final.json'), 'utf8'));
        // The edited spec and the ordinary specs exercise different instrumented functions.
        expect(report).toMatchObject({
            [join(root, source)]: { f: { 0: 2, 1: baseline.files.size - 1 } },
        });

        const mixed = run('mixed', merge('mixed-source', failingBody, true));
        expect(mixed.status, mixed.output).toBe(1);
        expect(mixed.executed.toSorted()).toEqual(baseline.executed.toSorted());
        expect(mixed.output).not.toContain('with bail enabled');
        console.info(
            `PR unit coverage fixture files: baseline ${baseline.files.size} (${baseline.elapsedMs} ms), ` +
                `affected failure ${failing.files.size} (${failing.elapsedMs} ms), passing ${passing.files.size}, mixed ${mixed.files.size}`
        );
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}, 80_000);
