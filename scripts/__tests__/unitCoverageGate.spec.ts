import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { selectValidationPlan } from '../prValidationScope.ts';
import {
    changedProductionLines,
    evaluateUnitCoverage,
    mergeUnitCoverage,
    readCoverageFloors,
} from '../unitCoverageGate.ts';

const temporaryRoots: string[] = [];

function temporaryRoot(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-unit-coverage-')));
    temporaryRoots.push(root);
    return root;
}

function command(cwd: string, executable: string, args: [string, ...string[]]): string {
    const result = spawnSync(executable, args, { cwd, encoding: 'utf8', timeout: 30_000 });
    if (result.status !== 0) {
        throw new Error(`${executable} ${args[0]} failed: ${result.stderr || result.stdout}`);
    }
    return result.stdout.trimEnd();
}

function commit(root: string): string {
    command(root, 'git', ['add', '--all']);
    command(root, 'git', [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.test',
        'commit',
        '-qm',
        'fixture',
    ]);
    return command(root, 'git', ['rev-parse', 'HEAD']);
}

const rootScript = join(dirname(fileURLToPath(import.meta.url)), '../unitCoverageGate.ts');
const dependencies = join(dirname(rootScript), '../node_modules');
const vitestBin = join(dependencies, 'vitest/vitest.mjs');
const shardCount = 8;
const floors = { version: 1, lines: 4000, statements: 4000, branches: 4000, functions: 4000 } satisfies ReturnType<
    typeof readCoverageFloors
>;

const location = { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } };
const coveredStructures = {
    fnMap: { 0: { name: 'fixture', decl: location, loc: location, line: 1 } },
    f: { 0: 1 },
    branchMap: { 0: { type: 'if', loc: location, locations: [location], line: 1 } },
    b: { 0: [1] },
};

afterEach(() => {
    for (const root of temporaryRoots.splice(0)) {
        rmSync(root, { force: true, recursive: true });
    }
});

describe('unit coverage gate', () => {
    it('selects broad validation for a floor-only change', () => {
        const plan = selectValidationPlan(['scripts/unitCoverageFloors.json']);
        expect(plan).toMatchObject({ profile: 'broad' });
    });

    it('compares Git content at the rename destination and ignores deleted, type declaration and test files', () => {
        const root = temporaryRoot();
        command(root, 'git', ['init', '-q']);
        mkdirSync(join(root, 'src'));
        const original = 'src/earlier name.ts';
        const renamed = 'src/ü quote\t".ts';
        const unchanged = Array.from({ length: 20 }, (_, index) => `export const value${index} = ${index};`);
        writeFileSync(join(root, original), `${unchanged.join('\n')}\nexport const old = 1;\n`);
        writeFileSync(join(root, 'src/deleted.ts'), 'export const deleted = 1;\n');
        const base = commit(root);
        rmSync(join(root, original));
        rmSync(join(root, 'src/deleted.ts'));
        writeFileSync(join(root, renamed), `${unchanged.join('\n')}\nexport const next = 2;\n`);
        writeFileSync(join(root, 'src/new.ts'), '// header\nexport const f = 1;\n');
        writeFileSync(join(root, 'src/declaration.d.ts'), 'declare const d: string;\n');
        writeFileSync(join(root, 'src/sample.spec.ts'), 'example();\n');
        const head = commit(root);

        expect(changedProductionLines(root, base, head)).toEqual(
            new Map([
                [renamed, [{ start: 21, count: 1 }]],
                ['src/new.ts', [{ start: 1, count: 2 }]],
            ])
        );
    });

    it('counts each changed executable line once, with a strict threshold from counts', () => {
        const path = 'src/one.ts';
        const locations = Array.from({ length: 21 }, (_, index) => {
            const line = index === 20 ? 18 : index + 1;
            return [index, { start: { line, column: index }, end: { line, column: index + 1 } }];
        });
        const snapshot = {
            [path]: {
                path,
                statementMap: Object.fromEntries(locations),
                s: Object.fromEntries(locations.map(([id], index) => [id, index < 17 || index === 20 ? 1 : 0])),
                ...coveredStructures,
            },
        };
        const result = evaluateUnitCoverage(snapshot, new Map([[path, [{ start: 1, count: 20 }]]]), floors, floors);
        expect(result.changed).toEqual({
            covered: 18,
            total: 20,
            uncovered: [
                { path, line: 19 },
                { path, line: 20 },
            ],
        });
        expect(result.failures).toEqual([]);

        const justBelow = { ...snapshot[path], s: { ...snapshot[path].s, 20: 0 } };
        const rejected = evaluateUnitCoverage(
            { [path]: justBelow },
            new Map([[path, [{ start: 1, count: 20 }]]]),
            floors,
            floors
        );
        expect(rejected.failures).toEqual([expect.stringContaining('17/20')]);
    });

    it('keeps Istanbul remapped endpoints and attributes merged hits to their start lines', async () => {
        const root = temporaryRoot();
        const input = join(root, 'input');
        const output = join(root, 'output');
        const path = 'src/app/App.tsx';
        const absolutePath = join(root, path);
        const identity = { revision: 'a'.repeat(40), runId: '5', attempt: '1' };
        mkdirSync(input);
        mkdirSync(dirname(absolutePath), { recursive: true });
        writeFileSync(absolutePath, '// Source text for the native HTML report.\n'.repeat(34));
        // These endpoint shapes came from the hosted Istanbul reports for JSX.
        const statementMap = {
            0: { start: { line: 33, column: 31 }, end: { line: 25, column: 9 } },
            1: { start: { line: 24, column: 20 }, end: { line: null, column: -1 } },
        };
        for (let shard = 1; shard <= shardCount; shard++) {
            const sourceRoot = join(root, `isolated-${shard}`);
            const sourcePath = join(sourceRoot, path);
            writeFileSync(
                join(input, `shard-${shard}.json`),
                JSON.stringify({
                    ...identity,
                    version: 1,
                    sourceRoot,
                    shard,
                    elapsedMs: 1000 + shard,
                    coverage: {
                        [sourcePath]: {
                            path: sourcePath,
                            statementMap,
                            s: { 0: shard === shardCount ? 1 : 0, 1: 0 },
                            ...coveredStructures,
                        },
                    },
                })
            );
        }

        const timings = await mergeUnitCoverage(input, output, root, identity, new Set([path]));
        expect(timings).toEqual(Array.from({ length: shardCount }, (_, index) => 1001 + index));
        const merged: Record<string, object> = JSON.parse(readFileSync(join(output, 'coverage-final.json'), 'utf8'));
        expect(merged[absolutePath]).toMatchObject({ statementMap, s: { 0: 1, 1: 0 } });
        const coverage = { [path]: { ...merged[absolutePath], path } };
        const result = evaluateUnitCoverage(coverage, new Map([[path, [{ start: 24, count: 10 }]]]), floors, floors);
        expect(result.changed).toEqual({ covered: 1, total: 2, uncovered: [{ path, line: 24 }] });
        const startLine = evaluateUnitCoverage(coverage, new Map([[path, [{ start: 33, count: 1 }]]]), floors, floors);
        expect(startLine.changed).toEqual({ covered: 1, total: 1, uncovered: [] });
    });

    it.each([
        { span: { ...location, end: { line: null, column: 0 } }, invalid: 'end line' },
        { span: { ...location, end: { line: 1, column: -1 } }, invalid: 'end column' },
        { span: { ...location, start: { line: 0, column: 0 } }, invalid: 'start line' },
        { span: { ...location, start: { line: 1, column: -1 } }, invalid: 'start column' },
    ])('rejects invalid coverage $invalid', ({ span, invalid }) => {
        const path = 'src/one.ts';
        const coverage = { [path]: { path, statementMap: { 0: span }, s: { 0: 1 }, ...coveredStructures } };
        expect(() => evaluateUnitCoverage(coverage, new Map(), floors, floors)).toThrow(`Invalid coverage ${invalid}`);
    });

    it('fails for floor decreases, invalid floors and missing changed reports', () => {
        expect(() => readCoverageFloors(JSON.stringify({ ...floors, lines: -1 }))).toThrow('coverage floors');
        expect(() => readCoverageFloors(JSON.stringify({ ...floors, functions: undefined }))).toThrow(
            'coverage floors'
        );
        const path = 'src/one.ts';
        const coverage = {
            [path]: {
                path,
                statementMap: { 0: { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } } },
                s: { 0: 1 },
                ...coveredStructures,
            },
        };
        const result = evaluateUnitCoverage(coverage, new Map([['src/missing.ts', [{ start: 1, count: 1 }]]]), floors, {
            ...floors,
            branches: floors.branches - 1,
        });
        expect(result.failures).toEqual([
            expect.stringContaining('src/missing.ts'),
            expect.stringContaining('branches floor decreased'),
        ]);
    });
});

function writeFixtureSource(root: string, yes: string, prefix = ''): void {
    writeFileSync(
        join(root, 'src/choice.ts'),
        `${prefix}export function choose(which: boolean) {
    if (which) {
        return '${yes}';
    }
    return 'no';
}
`
    );
    writeFileSync(join(root, 'src/commentOnly.ts'), '// No events yet.\n');
    writeFileSync(join(root, 'src/abstractClass.ts'), 'export abstract class EventBus { abstract emit(): void; }\n');
    writeFileSync(join(root, 'src/never.ts'), 'export type Shape = boolean;\nMath.abs(-1);\n');
    writeFileSync(join(root, 'src/runtimeClass.ts'), 'export class Counter { value = Math.abs(-1); }\n');
    writeFileSync(join(root, 'src/typeOnly.ts'), 'export type State = { run: boolean };\n');
}

it('collects complementary Istanbul hits across disjoint roots and enforces floors against the tested merge', () => {
    const root = temporaryRoot();
    const input = join(root, 'input');
    const output = join(root, 'output');
    const checkout = join(root, 'checkout');
    const summary = join(root, 'summary');
    mkdirSync(join(checkout, 'src'), { recursive: true });
    mkdirSync(input);
    command(checkout, 'git', ['init', '-q', '-b', 'base']);
    writeFixtureSource(checkout, 'old');
    let base = commit(checkout);
    command(checkout, 'git', ['switch', '-qc', 'feature']);
    writeFixtureSource(checkout, 'yes');
    let head = commit(checkout);
    command(checkout, 'git', ['switch', '-q', 'base']);
    const prefix = 'export const baseOnly = 0;\n\n';
    writeFixtureSource(checkout, 'old', prefix);
    const advancedBase = commit(checkout);
    command(checkout, 'git', [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.test',
        'merge',
        '--no-ff',
        '--quiet',
        'feature',
    ]);
    let revision = command(checkout, 'git', ['rev-parse', 'HEAD']);
    expect(changedProductionLines(checkout, advancedBase, revision)).toEqual(
        new Map([['src/choice.ts', [{ start: 5, count: 1 }]]])
    );

    for (let shard = 1; shard <= shardCount; shard++) {
        const sourceRoot = join(root, `isolated-${shard}`);
        mkdirSync(join(sourceRoot, 'src'), { recursive: true });
        symlinkSync(dependencies, join(sourceRoot, 'node_modules'), 'junction');
        writeFixtureSource(sourceRoot, 'yes', prefix);
        const useYes = shard % 2 === 1;
        writeFileSync(
            join(sourceRoot, 'vite.config.mjs'),
            `
            export default { test: { globals: true, maxWorkers: 1, coverage: {
                provider: 'istanbul', include: ['src/**/*.ts'], exclude: ['**/*.spec.ts'],
            } } };
        `
        );
        writeFileSync(
            join(sourceRoot, 'src/choice.spec.ts'),
            `
            import { choose } from './choice';
            it('executes one arm', () => expect(choose(${useYes})).toBe('${useYes ? 'yes' : 'no'}'));
        `
        );
        command(sourceRoot, process.execPath, [vitestBin, 'run', '--coverage', '--coverage.reporter=json']);
        const coverage: Record<string, unknown> = JSON.parse(
            readFileSync(join(sourceRoot, 'coverage/coverage-final.json'), 'utf8')
        );
        for (const path of ['src/commentOnly.ts', 'src/abstractClass.ts']) {
            expect(Object.hasOwn(coverage, join(sourceRoot, path))).toBe(false);
        }
        writeFileSync(
            join(input, `shard-${shard}.json`),
            JSON.stringify({
                version: 1,
                shard,
                sourceRoot,
                revision,
                runId: '5',
                attempt: '1',
                elapsedMs: 1000,
                coverage,
            })
        );
    }

    const runGate = () =>
        spawnSync(process.execPath, [rootScript], {
            cwd: checkout,
            encoding: 'utf8',
            timeout: 30_000,
            env: {
                ...process.env,
                COVERAGE_MODE: 'pr',
                BASE_SHA: base,
                HEAD_SHA: head,
                GITHUB_SHA: revision,
                GITHUB_RUN_ID: '5',
                GITHUB_RUN_ATTEMPT: '1',
                GITHUB_STEP_SUMMARY: summary,
                COVERAGE_SHARDS: input,
                COVERAGE_REPORT: output,
            },
        });
    const missingFloor = runGate();
    expect(missingFloor.stderr).toContain('Coverage floors missing');
    expect(missingFloor.status).toBe(1);
    const measured = readCoverageFloors(readFileSync(join(output, 'measured-floors.json'), 'utf8'));
    expect(measured.lines).toBeGreaterThan(0);
    expect(measured.lines).toBeLessThan(10_000);
    expect(measured.branches).toBe(10_000);
    expect(readFileSync(join(output, 'gate.json'), 'utf8')).toContain('"covered": 1,\n    "total": 1');
    expect(readFileSync(join(output, 'index.html'), 'utf8')).toContain('never.ts');
    expect(readFileSync(summary, 'utf8')).toContain('Changed executable lines covered: 1 / 1');

    // Add only the measured floor file to the tested tree. The source and its
    // coverage counters stay identical while the tested commit identity changes.
    mkdirSync(join(checkout, 'scripts'));
    writeFileSync(join(checkout, 'scripts/unitCoverageFloors.json'), JSON.stringify(measured));
    command(checkout, 'git', ['add', '--all']);
    command(checkout, 'git', [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.test',
        'commit',
        '--amend',
        '--no-edit',
    ]);
    const rebindFixtureReports = () => {
        const prior = revision;
        revision = command(checkout, 'git', ['rev-parse', 'HEAD']);
        for (let shard = 1; shard <= shardCount; shard++) {
            const packet = join(input, `shard-${shard}.json`);
            writeFileSync(packet, readFileSync(packet, 'utf8').replace(prior, revision));
        }
    };
    rebindFixtureReports();
    const initialized = runGate();
    expect(initialized.stderr).toBe('');
    expect(initialized.status).toBe(0);

    base = revision;
    command(checkout, 'git', ['switch', '-qc', 'type-change']);
    writeFileSync(join(checkout, 'src/commentOnly.ts'), '// Still no events.\n');
    writeFileSync(
        join(checkout, 'src/abstractClass.ts'),
        'export abstract class EventBus { abstract emit(name: string): void; }\n'
    );
    writeFileSync(join(checkout, 'src/typeOnly.ts'), 'export type State = { run: number };\n');
    head = commit(checkout);
    command(checkout, 'git', ['switch', '--detach', base]);
    command(checkout, 'git', [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.test',
        'merge',
        '--no-ff',
        '--quiet',
        'type-change',
    ]);
    rebindFixtureReports();
    const changedType = runGate();
    expect(changedType.stderr).toBe('');
    expect(changedType.status).toBe(0);
    expect(readFileSync(summary, 'utf8')).toContain('No changed executable lines.');
    const zeroLines: { changed: unknown } = JSON.parse(readFileSync(join(output, 'gate.json'), 'utf8'));
    expect(zeroLines.changed).toEqual({ covered: 0, total: 0, uncovered: [] });

    const originals = new Map<string, string>();
    for (let shard = 1; shard <= shardCount; shard++) {
        const path = join(input, `shard-${shard}.json`);
        const original = readFileSync(path, 'utf8');
        const packet: { coverage: Record<string, unknown>; sourceRoot: string } = JSON.parse(original);
        for (const runtimePath of ['src/never.ts', 'src/runtimeClass.ts']) {
            const runtime = join(packet.sourceRoot, runtimePath);
            expect(Object.hasOwn(packet.coverage, runtime)).toBe(true);
            delete packet.coverage[runtime];
        }
        originals.set(path, original);
        writeFileSync(path, JSON.stringify(packet));
    }
    const missingRuntime = runGate();
    expect(missingRuntime.status).toBe(1);
    expect(missingRuntime.stderr).toContain(
        'Merged coverage omitted production files: "src/never.ts", "src/runtimeClass.ts"'
    );
    for (const [path, original] of originals) {
        writeFileSync(path, original);
    }

    const reportPath = join(input, 'shard-8.json');
    const saved = readFileSync(reportPath, 'utf8');
    writeFileSync(reportPath, saved.replace('"attempt":"1"', '"attempt":"2"'));
    const stale = runGate();
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain('Coverage identity mismatch in shard-8.json');
    rmSync(reportPath);
    const missing = runGate();
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('exactly one report from each of the 8 unit shards');
    writeFileSync(join(input, 'shard-9.json'), saved);
    const unexpected = runGate();
    expect(unexpected.status).toBe(1);
    expect(unexpected.stderr).toContain('exactly one report from each of the 8 unit shards');
}, 45_000);

it('gates a main commit against its first parent in explicit main mode', () => {
    const root = temporaryRoot();
    const input = join(root, 'input');
    const output = join(root, 'output');
    const summary = join(root, 'summary');
    const checkout = join(root, 'checkout');
    mkdirSync(join(checkout, 'src'), { recursive: true });
    mkdirSync(join(checkout, 'scripts'), { recursive: true });
    mkdirSync(input);
    command(checkout, 'git', ['init', '-q', '-b', 'main']);
    writeFileSync(join(checkout, 'src/main.ts'), 'export const stable = 1;\n');
    const zeroFloors = { version: 1, lines: 0, statements: 0, branches: 0, functions: 0 };
    writeFileSync(join(checkout, 'scripts/unitCoverageFloors.json'), JSON.stringify(zeroFloors));
    const base = commit(checkout);
    writeFileSync(join(checkout, 'src/main.ts'), 'export const stable = 1;\nexport const added = 2;\n');
    let revision = commit(checkout);
    const span = (line: number) => ({ start: { line, column: 0 }, end: { line, column: 20 } });
    const writePackets = () => {
        for (let shard = 1; shard <= shardCount; shard++) {
            const sourceRoot = join(root, `isolated-${shard}`);
            mkdirSync(join(sourceRoot, 'src'), { recursive: true });
            const path = join(sourceRoot, 'src/main.ts');
            writeFileSync(path, readFileSync(join(checkout, 'src/main.ts')));
            writeFileSync(
                join(input, `shard-${shard}.json`),
                JSON.stringify({
                    version: 1,
                    shard,
                    sourceRoot,
                    revision,
                    runId: '5',
                    attempt: '1',
                    elapsedMs: 1000,
                    coverage: {
                        [path]: {
                            path,
                            statementMap: { 0: span(1), 1: span(2) },
                            s: { 0: 0, 1: 1 },
                            fnMap: { 0: { name: 'added', decl: span(2), loc: span(2), line: 2 } },
                            f: { 0: 1 },
                            branchMap: { 0: { type: 'binary-expr', loc: span(2), locations: [span(2)], line: 2 } },
                            b: { 0: [1] },
                        },
                    },
                })
            );
        }
    };
    writePackets();
    const runGate = (overrides: Record<string, string | undefined> = {}) => {
        const env: Record<string, string | undefined> = {
            ...process.env,
            COVERAGE_MODE: 'main',
            GITHUB_SHA: revision,
            GITHUB_RUN_ID: '5',
            GITHUB_RUN_ATTEMPT: '1',
            GITHUB_STEP_SUMMARY: summary,
            COVERAGE_SHARDS: input,
            COVERAGE_REPORT: output,
            // Main mode must ignore both PR event revisions.
            BASE_SHA: 'b'.repeat(40),
            HEAD_SHA: 'c'.repeat(40),
            ...overrides,
        };
        for (const key of Object.keys(env)) {
            if (env[key] === undefined) {
                delete env[key];
            }
        }
        return spawnSync(process.execPath, [rootScript], {
            cwd: checkout,
            encoding: 'utf8',
            timeout: 30_000,
            env,
        });
    };

    const passed = runGate();
    expect(passed.stderr).toBe('');
    expect(passed.status).toBe(0);
    const gate: { revision: Record<string, string>; changed: Record<string, unknown> } = JSON.parse(
        readFileSync(join(output, 'gate.json'), 'utf8')
    );
    expect(gate.revision).toEqual({ tested: revision, base, head: revision, runId: '5', attempt: '1' });
    expect(gate.changed).toEqual({ covered: 1, total: 1, uncovered: [] });
    expect(readFileSync(summary, 'utf8')).toContain('### Unit coverage');
    expect(readFileSync(summary, 'utf8')).toContain('Changed executable lines covered: 1 / 1');

    // The same gate fails closed on a missing or extra shard report.
    const shardEight = join(input, 'shard-8.json');
    const saved = readFileSync(shardEight, 'utf8');
    rmSync(shardEight);
    const missing = runGate();
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('exactly one report from each of the 8 unit shards');
    writeFileSync(shardEight, saved);
    writeFileSync(join(input, 'shard-9.json'), saved);
    const extra = runGate();
    expect(extra.status).toBe(1);
    expect(extra.stderr).toContain('exactly one report from each of the 8 unit shards');
    rmSync(join(input, 'shard-9.json'));

    // The changed-line minimum still applies to the main commit's production delta.
    for (let shard = 1; shard <= shardCount; shard++) {
        const file = join(input, `shard-${shard}.json`);
        const packet: { coverage: Record<string, { s: Record<string, number> }> } = JSON.parse(
            readFileSync(file, 'utf8')
        );
        for (const fileCoverage of Object.values(packet.coverage)) {
            fileCoverage.s['1'] = 0;
        }
        writeFileSync(file, JSON.stringify(packet));
    }
    const uncovered = runGate();
    expect(uncovered.status).toBe(1);
    expect(uncovered.stderr).toContain('Changed executable line coverage 0/1 is below 90%');
    writePackets();

    // A proposed floor above the measured main coverage still fails.
    writeFileSync(join(checkout, 'scripts/unitCoverageFloors.json'), JSON.stringify({ ...zeroFloors, lines: 6000 }));
    const floorRevision = commit(checkout);
    revision = floorRevision;
    writePackets();
    const floorFailure = runGate();
    expect(floorFailure.status).toBe(1);
    expect(floorFailure.stderr).toContain('lines coverage 1/2 is below its 60.00% floor');

    // The previous floor is the first parent's, so a main-mode decrease still fails.
    writeFileSync(join(checkout, 'scripts/unitCoverageFloors.json'), JSON.stringify({ ...zeroFloors, lines: 4000 }));
    const decreasedRevision = commit(checkout);
    revision = decreasedRevision;
    writePackets();
    const floorDecrease = runGate();
    expect(floorDecrease.status).toBe(1);
    expect(floorDecrease.stderr).toContain('lines floor decreased from 60.00% to 40.00%');

    // The checkout must be the tested GITHUB_SHA.
    const mismatched = runGate({ GITHUB_SHA: base });
    expect(mismatched.status).toBe(1);
    expect(mismatched.stderr).toContain('Coverage checkout must be the tested main revision');

    // A root commit has no first parent to diff against.
    const orphan = temporaryRoot();
    command(orphan, 'git', ['init', '-q', '-b', 'main']);
    writeFileSync(join(orphan, 'root.ts'), 'export const root = 1;\n');
    const rootCommit = commit(orphan);
    const noParent = spawnSync(process.execPath, [rootScript], {
        cwd: orphan,
        encoding: 'utf8',
        timeout: 30_000,
        env: {
            ...process.env,
            COVERAGE_MODE: 'main',
            GITHUB_SHA: rootCommit,
            GITHUB_RUN_ID: '5',
            GITHUB_RUN_ATTEMPT: '1',
            GITHUB_STEP_SUMMARY: summary,
            COVERAGE_SHARDS: input,
            COVERAGE_REPORT: output,
        },
    });
    expect(noParent.status).toBe(1);
    expect(noParent.stderr).toContain('Coverage revision must be a main commit with a first parent');

    // COVERAGE_MODE is required and must name one of the two modes.
    const missingMode = runGate({ COVERAGE_MODE: undefined });
    expect(missingMode.status).toBe(1);
    expect(missingMode.stderr).toContain('Unit coverage requires COVERAGE_MODE');
    const invalidMode = runGate({ COVERAGE_MODE: 'nightly' });
    expect(invalidMode.status).toBe(1);
    expect(invalidMode.stderr).toContain('Unit coverage COVERAGE_MODE must be pr or main');
}, 60_000);
