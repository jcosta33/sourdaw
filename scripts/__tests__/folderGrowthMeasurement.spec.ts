import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { expect, it } from 'vitest';

const GIT_TIMEOUT = 5000;
const CLI_TIMEOUT = 10000;
const FIXTURE_HEADROOM = 15000;
const caseDeadline = (gitCalls: number, cliCalls: number) =>
    gitCalls * GIT_TIMEOUT + cliCalls * CLI_TIMEOUT + FIXTURE_HEADROOM;

function fixture(prefix: string) {
    const root = mkdtempSync(join(tmpdir(), prefix));
    const env = {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.test',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.test',
    };
    const git = (...args: string[]) => {
        const result = spawnSync('git', args, { cwd: root, env, encoding: 'utf8', timeout: GIT_TIMEOUT });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
    };
    const run = (...args: string[]) =>
        spawnSync(process.execPath, [resolve(import.meta.dirname, '../folderGrowthMeasurement.ts'), ...args], {
            cwd: root,
            env,
            encoding: 'utf8',
            timeout: CLI_TIMEOUT,
        });
    const cleanup = () => rmSync(root, { recursive: true, force: true });
    return { root, git, run, cleanup };
}

it(
    'reports growth against the actual merged tree',
    () => {
        const { root, git, run, cleanup } = fixture('folder-growth-');
        try {
            git('init', '-b', 'main');
            mkdirSync(join(root, 'src'));
            for (let i = 0; i < 58; i++) {
                writeFileSync(join(root, `src/file${i}.ts`), 'export {};\n');
            }
            git('add', '.');
            git('commit', '-m', 'base');
            const base = git('rev-parse', 'HEAD');
            git('checkout', '-b', 'other');
            writeFileSync(join(root, 'src/other.ts'), 'export {};\n');
            git('add', '.');
            git('commit', '-m', 'other');
            const other = git('rev-parse', 'HEAD');
            git('checkout', 'main');
            writeFileSync(join(root, 'src/main.ts'), 'export {};\n');
            git('add', '.');
            git('commit', '-m', 'main');
            const main = git('rev-parse', 'HEAD');
            const baseTree = git('rev-parse', `${base}^{tree}`);
            for (const tip of [main, other]) {
                const tipTree = git('rev-parse', `${tip}^{tree}`);
                const control = run(baseTree, tipTree);
                expect(control.error).toBeUndefined();
                expect(control.status).toBe(0);
                expect(JSON.parse(control.stdout).directories).toEqual([
                    {
                        directory: 'src',
                        before: { production: 58, test: 0, generated: 0 },
                        after: { production: 59, test: 0, generated: 0 },
                        band: 'architecture review',
                    },
                ]);
            }
            git('merge', '--no-ff', '--no-edit', other);
            expect(git('rev-parse', 'HEAD^1')).toBe(main);
            expect(git('rev-parse', 'HEAD^2')).toBe(other);
            expect(git('merge-base', main, other)).toBe(base);
            const before = git('rev-parse', `${main}^{tree}`);
            const after = git('rev-parse', 'HEAD^{tree}');
            const result = run(before, after);
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(0);
            expect(JSON.parse(result.stdout)).toMatchObject({
                baseTree: before,
                candidateTree: after,
                directories: [
                    {
                        directory: 'src',
                        before: { production: 59, test: 0, generated: 0 },
                        after: { production: 60, test: 0, generated: 0 },
                        band: 'strong warning',
                    },
                ],
            });
        } finally {
            cleanup();
        }
    },
    caseDeadline(21, 3)
);

it(
    'classifies boundary growth and ignores unchanged large directories',
    () => {
        const { root, git, run, cleanup } = fixture('folder-bands-');
        try {
            git('init', '-b', 'main');
            for (const n of [0, 20, 21, 30, 31, 39, 40, 59, 60, 99, 100]) {
                const dir = join(root, `src/d${n}`);
                mkdirSync(dir, { recursive: true });
                for (let i = 0; i < Math.max(0, n - 1); i++) {
                    writeFileSync(join(dir, `f${i}.ts`), 'export {};\n');
                }
            }
            mkdirSync(join(root, 'src/unchanged'), { recursive: true });
            for (let i = 0; i < 100; i++) {
                writeFileSync(join(root, `src/unchanged/f${i}.ts`), 'export {};\n');
            }
            git('add', '.');
            git('commit', '-m', 'base');
            const before = git('rev-parse', 'HEAD^{tree}');
            for (const n of [0, 20, 21, 30, 31, 39, 40, 59, 60, 99, 100]) {
                writeFileSync(join(root, `src/d${n}/new.ts`), 'export {};\n');
            }
            git('add', '.');
            git('commit', '-m', 'growth');
            const after = git('rev-parse', 'HEAD^{tree}');
            const result = run(before, after);
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(0);
            const output = JSON.parse(result.stdout);
            expect(output.directories.find((row: { directory: string }) => row.directory === 'src/d0')).toEqual({
                directory: 'src/d0',
                before: { production: 0, test: 0, generated: 0 },
                after: { production: 1, test: 0, generated: 0 },
                band: 'normal',
            });
            expect(
                output.directories.filter((row: { directory: string }) =>
                    ['src/d60', 'src/d99', 'src/d100'].includes(row.directory)
                )
            ).toEqual([
                {
                    directory: 'src/d100',
                    before: { production: 99, test: 0, generated: 0 },
                    after: { production: 100, test: 0, generated: 0 },
                    band: 'critical',
                },
                {
                    directory: 'src/d60',
                    before: { production: 59, test: 0, generated: 0 },
                    after: { production: 60, test: 0, generated: 0 },
                    band: 'strong warning',
                },
                {
                    directory: 'src/d99',
                    before: { production: 98, test: 0, generated: 0 },
                    after: { production: 99, test: 0, generated: 0 },
                    band: 'strong warning',
                },
            ]);
            expect(
                output.directories.map((row: { directory: string; band: string }) => [row.directory, row.band])
            ).toEqual([
                ['src/d0', 'normal'],
                ['src/d100', 'critical'],
                ['src/d20', 'normal'],
                ['src/d21', 'consider cohesion'],
                ['src/d30', 'consider cohesion'],
                ['src/d31', 'warn'],
                ['src/d39', 'warn'],
                ['src/d40', 'architecture review'],
                ['src/d59', 'architecture review'],
                ['src/d60', 'strong warning'],
                ['src/d99', 'strong warning'],
            ]);
        } finally {
            cleanup();
        }
    },
    caseDeadline(7, 1)
);

it(
    'reports direct composition changes and rejects non-tree arguments',
    () => {
        const { root, git, run, cleanup } = fixture('folder-composition-');
        try {
            git('init', '-b', 'main');
            mkdirSync(join(root, 'src/a'), { recursive: true });
            mkdirSync(join(root, 'src/b'), { recursive: true });
            writeFileSync(join(root, 'src/a/move.ts'), 'export {};\n');
            writeFileSync(join(root, 'src/a/replace.ts'), 'export {};\n');
            writeFileSync(join(root, 'src/b/stay.ts'), 'export {};\n');
            git('add', '.');
            git('commit', '-m', 'base');
            const before = git('rev-parse', 'HEAD^{tree}');
            git('mv', 'src/a/move.ts', 'src/b/move.ts');
            git('mv', 'src/a/replace.ts', 'src/a/replace.spec.ts');
            git('mv', 'src/b/stay.ts', 'src/b/renamed.ts');
            writeFileSync(join(root, 'root.spec.ts'), 'export {};\n');
            mkdirSync(join(root, 'src/a/nested'), { recursive: true });
            writeFileSync(join(root, 'src/a/nested/é space\t.ts'), '// generated\n');
            git('add', '.');
            git('commit', '-m', 'changes');
            const after = git('rev-parse', 'HEAD^{tree}');
            const result = run(before, after);
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(0);
            expect(JSON.parse(result.stdout).directories).toEqual([
                {
                    directory: '.',
                    before: { production: 0, test: 0, generated: 0 },
                    after: { production: 0, test: 1, generated: 0 },
                    band: 'normal',
                },
                {
                    directory: 'src/a',
                    before: { production: 2, test: 0, generated: 0 },
                    after: { production: 0, test: 1, generated: 0 },
                },
                {
                    directory: 'src/a/nested',
                    before: { production: 0, test: 0, generated: 0 },
                    after: { production: 1, test: 0, generated: 0 },
                    band: 'normal',
                },
                {
                    directory: 'src/b',
                    before: { production: 1, test: 0, generated: 0 },
                    after: { production: 2, test: 0, generated: 0 },
                    band: 'normal',
                },
            ]);
            const bad = run('HEAD', after);
            expect(bad.error).toBeUndefined();
            expect(bad.status).not.toBe(0);
            expect(bad.stderr).not.toBe('');
        } finally {
            cleanup();
        }
    },
    caseDeadline(10, 2)
);

it(
    'counts only trusted unchanged generated source separately',
    () => {
        const { root, git, run, cleanup } = fixture('folder-generated-');
        try {
            git('init', '-b', 'main');
            const path = 'src/modules/AudioEngine/wasm/daw_dsp.js';
            const data = '// generated source\n';
            mkdirSync(join(root, 'src/modules/AudioEngine/wasm'), { recursive: true });
            mkdirSync(join(root, 'public/wasm'), { recursive: true });
            writeFileSync(join(root, path), data);
            for (let i = 0; i < 58; i++) {
                writeFileSync(join(root, `src/modules/AudioEngine/wasm/f${i}.ts`), 'export {};\n');
            }
            const digest = `sha256:${createHash('sha256').update(data).digest('hex')}`;
            writeFileSync(
                join(root, 'public/wasm/manifest.json'),
                JSON.stringify({ packages: { dsp: { artifacts: { [path]: digest } } } })
            );
            git('add', '.');
            git('commit', '-m', 'base');
            const before = git('rev-parse', 'HEAD^{tree}');
            writeFileSync(join(root, 'src/modules/AudioEngine/wasm/new.ts'), '// generated but unverified\n');
            git('add', '.');
            git('commit', '-m', 'new source');
            const unchangedGeneratedTree = git('rev-parse', 'HEAD^{tree}');
            const unchanged = run(before, unchangedGeneratedTree);
            expect(unchanged.error).toBeUndefined();
            expect(unchanged.status).toBe(0);
            expect(JSON.parse(unchanged.stdout).directories).toEqual([
                {
                    directory: 'src/modules/AudioEngine/wasm',
                    before: { production: 58, test: 0, generated: 1 },
                    after: { production: 59, test: 0, generated: 1 },
                    band: 'strong warning',
                },
            ]);
            writeFileSync(join(root, path), '// changed generated source\n');
            git('add', '.');
            git('commit', '-m', 'changed');
            const after = git('rev-parse', 'HEAD^{tree}');
            const result = run(unchangedGeneratedTree, after);
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(0);
            expect(JSON.parse(result.stdout).directories).toEqual([
                {
                    directory: 'src/modules/AudioEngine/wasm',
                    before: { production: 59, test: 0, generated: 1 },
                    after: { production: 60, test: 0, generated: 0 },
                },
            ]);
        } finally {
            cleanup();
        }
    },
    caseDeadline(10, 2)
);

it(
    'reports a destination crossing and neutral or reduced legacy composition',
    () => {
        const { root, git, run, cleanup } = fixture('folder-rename-');
        try {
            git('init', '-b', 'main');
            for (const name of ['source', 'destination', 'neutral', 'reduced', 'same']) {
                mkdirSync(join(root, 'src', name), { recursive: true });
            }
            for (let i = 0; i < 100; i++) {
                writeFileSync(join(root, `src/neutral/f${i}.ts`), 'export {};\n');
                writeFileSync(join(root, `src/reduced/f${i}.ts`), 'export {};\n');
            }
            for (let i = 0; i < 59; i++) {
                writeFileSync(join(root, `src/destination/f${i}.ts`), 'export {};\n');
            }
            writeFileSync(join(root, 'src/source/move.ts'), 'export {};\n');
            writeFileSync(join(root, 'src/same/old.ts'), 'export {};\n');
            git('add', '.');
            git('commit', '-m', 'base');
            const before = git('rev-parse', 'HEAD^{tree}');
            git('mv', 'src/source/move.ts', 'src/destination/move.ts');
            git('mv', 'src/same/old.ts', 'src/same/new.ts');
            git('mv', 'src/neutral/f0.ts', 'src/neutral/f0.spec.ts');
            git('rm', 'src/reduced/f0.ts');
            git('commit', '-m', 'changes');
            const after = git('rev-parse', 'HEAD^{tree}');
            const result = run(before, after);
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(0);
            expect(JSON.parse(result.stdout).directories).toEqual([
                {
                    directory: 'src/destination',
                    before: { production: 59, test: 0, generated: 0 },
                    after: { production: 60, test: 0, generated: 0 },
                    band: 'strong warning',
                },
                {
                    directory: 'src/neutral',
                    before: { production: 100, test: 0, generated: 0 },
                    after: { production: 99, test: 1, generated: 0 },
                },
                {
                    directory: 'src/reduced',
                    before: { production: 100, test: 0, generated: 0 },
                    after: { production: 99, test: 0, generated: 0 },
                },
                {
                    directory: 'src/source',
                    before: { production: 1, test: 0, generated: 0 },
                    after: { production: 0, test: 0, generated: 0 },
                },
            ]);
        } finally {
            cleanup();
        }
    },
    caseDeadline(10, 1)
);

it(
    'rejects invalid CLI arguments and malformed trusted evidence',
    () => {
        const { root, git, run, cleanup } = fixture('folder-invalid-');
        try {
            git('init', '-b', 'main');
            writeFileSync(join(root, 'root.spec.ts'), 'export {};\n');
            git('add', '.');
            git('commit', '-m', 'valid');
            const commit = git('rev-parse', 'HEAD');
            const tree = git('rev-parse', 'HEAD^{tree}');
            mkdirSync(join(root, 'public/wasm'), { recursive: true });
            writeFileSync(join(root, 'public/wasm/manifest.json'), '{invalid');
            git('add', '.');
            git('commit', '-m', 'invalid evidence');
            const badTree = git('rev-parse', 'HEAD^{tree}');
            for (const args of [
                [],
                [tree],
                [tree, tree, tree],
                [commit, tree],
                [tree.slice(0, 8), tree],
                [badTree, tree],
            ]) {
                const result = run(...args);
                expect(result.error).toBeUndefined();
                expect(result.status).not.toBe(0);
                expect(result.stderr).not.toBe('');
            }
        } finally {
            cleanup();
        }
    },
    caseDeadline(8, 6)
);
