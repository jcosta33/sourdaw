import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { findNativeExceptionGrowth } from '../lintNativeExceptionGrowth';
import { GENERATED_SIZE_EXEMPTIONS } from '../lintSizeCeilings';

const FIXTURE_RULES = [
    'func-style',
    'promise/always-return',
    'typescript/no-unnecessary-condition',
    'typescript/prefer-promise-reject-errors',
    'typescript/restrict-template-expressions',
] as const;

type Override = { files: string[]; excludeFiles?: string[]; rules: Record<string, unknown> };
type Config = {
    plugins: string[];
    options: { typeAware: boolean };
    ignorePatterns: string[];
    rules: Record<string, unknown>;
    overrides: Override[];
};

function override(head: Config, index: number): Override {
    const result = head.overrides[index];
    if (!result) {
        throw new Error(`missing fixture override ${index}`);
    }
    return result;
}

function config(): Config {
    return {
        plugins: ['typescript', 'promise'],
        options: { typeAware: true },
        ignorePatterns: ['generated/**'],
        rules: Object.fromEntries(FIXTURE_RULES.slice(1).map((rule) => [rule, 'error'])),
        overrides: [
            {
                files: ['src/useCases/**'],
                excludeFiles: ['**/*.spec.ts'],
                rules: { 'func-style': ['error', 'declaration'] },
            },
            { files: ['a.ts', 'b.ts'], rules: { 'func-style': 'off' } },
            { files: ['b.ts', 'c.ts'], rules: { 'promise/always-return': 'off' } },
        ],
    };
}

function compare(head: ReturnType<typeof config>): string[] {
    return findNativeExceptionGrowth(JSON.stringify(config()), JSON.stringify(head));
}

describe('native exception growth', () => {
    it('rejects additions, path swaps, rule transfers and globs', () => {
        for (const files of [['a.ts', 'b.ts', 'z.ts'], ['a.ts', 'z.ts'], ['src/**']]) {
            const head = config();
            override(head, 1).files = files;
            expect(compare(head)).toContainEqual(expect.stringContaining('new func-style exemption'));
        }
    });

    it.each(FIXTURE_RULES)('rejects a new file exemption for %s', (rule) => {
        const head = config();
        head.overrides.push({ files: ['z.ts'], rules: { [rule]: 'off' } });
        expect(compare(head)).toContain(
            `z.ts: new ${rule} exemption in .oxlintrc.json; exemptions may only be removed.`
        );
    });

    it('rejects a transfer between rules while retaining the same association count', () => {
        const head = config();
        override(head, 1).files = ['a.ts', 'b.ts', 'c.ts'];
        override(head, 2).files = ['b.ts'];
        expect(compare(head)).toContain(
            'c.ts: new func-style exemption in .oxlintrc.json; exemptions may only be removed.'
        );
    });

    it('recognizes off severities and split or multi-rule overrides', () => {
        const head = config();
        head.overrides.push({ files: ['z.ts'], excludeFiles: [], rules: { 'func-style': [0] } });
        delete override(head, 3).excludeFiles;
        expect(compare(head)).toContainEqual(expect.stringContaining('z.ts: new func-style exemption'));
        const tuple = config();
        override(tuple, 1).rules['func-style'] = ['off'];
        expect(compare(tuple)).toEqual([]);
        override(tuple, 1).rules['func-style'] = ['allow'];
        override(tuple, 1).files.push('z.ts');
        expect(compare(tuple)).toContainEqual(expect.stringContaining('z.ts: new func-style exemption'));
        const split = config();
        override(split, 1).files = ['a.ts'];
        split.overrides.push({ files: ['b.ts'], rules: { 'func-style': 0, 'promise/always-return': 0 } });
        expect(compare(split)).toEqual([]);
        override(split, 3).files.push('z.ts');
        expect(compare(split)).toContainEqual(expect.stringContaining('z.ts: new func-style exemption'));
    });

    it('allows multiple removals and retirement of the last entry', () => {
        const head = config();
        override(head, 1).files = ['a.ts'];
        head.overrides.splice(2, 1);
        expect(compare(head)).toEqual([]);
        head.overrides.splice(1, 1);
        expect(compare(head)).toEqual([]);
    });

    it.each<[string, (head: Config) => void, string]>([
        [
            'root severity',
            (head: Config) => {
                head.rules['promise/always-return'] = 'off';
            },
            'root setting for promise/always-return',
        ],
        [
            'scope removal',
            (head: Config) => {
                override(head, 0).files = [];
            },
            'preserve enforcing scope and setting for func-style',
        ],
        [
            'scope exclusion',
            (head: Config) => {
                override(head, 0).excludeFiles = ['**/*.spec.ts', 'src/**'];
            },
            'preserve enforcing scope and setting for func-style',
        ],
        [
            'scope severity',
            (head: Config) => {
                override(head, 0).rules['func-style'] = ['warn'];
            },
            'preserve enforcing scope and setting for func-style',
        ],
        [
            'type awareness',
            (head: Config) => {
                head.options.typeAware = false;
            },
            'typeAware changed',
        ],
        [
            'plugin removal',
            (head: Config) => {
                head.plugins = ['typescript'];
            },
            'protected plugins must remain enabled',
        ],
        [
            'ignore broadening',
            (head: Config) => {
                head.ignorePatterns.push('src/**');
            },
            'ignorePatterns may only shrink',
        ],
        [
            'inherited config',
            (head: Config) => {
                Object.assign(head, { extends: ['other.json'] });
            },
            'extends must remain empty',
        ],
    ])('rejects %s', (_name, mutate, expected) => {
        const head = config();
        mutate(head);
        expect(compare(head)).toContainEqual(expect.stringContaining(expected));
    });

    it.each<[string, (head: Config) => void, string]>([
        [
            'disabled override exclusion',
            (head: Config) => {
                Object.assign(override(head, 1), { excludeFiles: ['a.ts'] });
            },
            'disabled override cannot use excludeFiles',
        ],
        [
            'override plugin removal',
            (head: Config) => {
                Object.assign(override(head, 0), { plugins: ['typescript'] });
            },
            'override plugins must retain typescript and promise',
        ],
        [
            'rule alias',
            (head: Config) => {
                Object.assign(head.rules, { '@typescript-eslint/no-unnecessary-condition': 'off' });
            },
            'ambiguous protected rule name',
        ],
    ])('rejects invalid %s', (_name, mutate, expected) => {
        const head = config();
        mutate(head);
        expect(() => compare(head)).toThrow(expected);
    });

    it('permits a wider enforcing scope and reduced exclusions', () => {
        const head = config();
        override(head, 0).files.push('src/ports/**');
        override(head, 0).excludeFiles = [];
        expect(compare(head)).toEqual([]);
    });

    it('allows unrelated plugin and settings changes and an empty extends list', () => {
        const head = config();
        head.plugins.push('react');
        Object.assign(head, { settings: { react: { version: 'detect' } }, extends: [] });
        expect(compare(head)).toEqual([]);
    });

    it('rejects duplicate keys before interpreting JSONC', () => {
        const text = JSON.stringify(config()).replace('"plugins":', '"plugins":[],"plugins":');
        expect(() => findNativeExceptionGrowth(JSON.stringify(config()), text)).toThrow('duplicate key plugins');
    });
});

describe('native growth command against Git merge base', { timeout: 30000 }, () => {
    let dir = '';
    afterEach(() => {
        if (dir) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    function seedSizeExemptions(root: string): void {
        for (const { path, generator } of GENERATED_SIZE_EXEMPTIONS) {
            const filePath = join(root, path);
            mkdirSync(dirname(filePath), { recursive: true });
            writeFileSync(filePath, `// Generated by ${generator}\n`);
            const generatorPath = join(root, generator);
            mkdirSync(dirname(generatorPath), { recursive: true });
            writeFileSync(generatorPath, '// fixture generator\n');
        }
        const exemptPaths = GENERATED_SIZE_EXEMPTIONS.map((exemption) => exemption.path).sort();
        writeFileSync(
            join(root, 'eslint.size-baseline.mjs'),
            `export const sizeBaselineFiles = ${JSON.stringify(exemptPaths)};\n`
        );
        writeFileSync(
            join(root, '.oxlint-plugins.json'),
            JSON.stringify({
                rules: {},
                overrides: [
                    {
                        files: exemptPaths,
                        rules: {
                            'max-lines': 'warn',
                            'max-lines-per-function': 'warn',
                            'max-depth': 'warn',
                            complexity: 'warn',
                        },
                    },
                ],
            })
        );
    }

    it('uses the merge base rather than the moved origin tip and reports actual exit status', () => {
        dir = mkdtempSync(join(tmpdir(), 'native-exception-growth-'));
        const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 20_000 });
        const write = (path: string, contents: string) => writeFileSync(join(dir, path), contents);
        const commit = (message: string) => {
            git('add', '-A');
            git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', message);
        };
        git('init', '-q');
        seedSizeExemptions(dir);
        write('oxlint-quality-baseline.json', '{}');
        write('.oxlintrc.json', JSON.stringify(config()));
        commit('base');
        const base = git('rev-parse', 'HEAD').trim();
        git('switch', '-qc', 'upstream');
        const upstream = config();
        override(upstream, 1).files = ['a.ts'];
        write('.oxlintrc.json', JSON.stringify(upstream));
        commit('upstream shrink');
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        git('switch', '-q', '--detach', base);
        const entry = pathToFileURL(resolve('scripts/checkSizeBaselineShrinks.ts')).href;
        const run = () =>
            spawnSync(
                process.execPath,
                [
                    '--input-type=module',
                    '-e',
                    `import { runSizeBaselineCheck } from ${JSON.stringify(entry)}; process.exitCode = await runSizeBaselineCheck(process.cwd());`,
                ],
                { cwd: dir, encoding: 'utf8', timeout: 20_000 }
            );
        expect(run()).toMatchObject({ status: 0, stderr: '' });
        const head = config();
        override(head, 1).files.push('z.ts');
        write('.oxlintrc.json', JSON.stringify(head));
        const result = run();
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('z.ts: new func-style exemption');
        const cases: [string, (head: Config) => void, string][] = [
            [
                'path swap',
                (value) => {
                    override(value, 1).files = ['a.ts', 'z.ts'];
                },
                'z.ts: new func-style exemption',
            ],
            [
                'rule transfer',
                (value) => {
                    override(value, 1).files = ['a.ts', 'b.ts', 'c.ts'];
                    override(value, 2).files = ['b.ts'];
                },
                'c.ts: new func-style exemption',
            ],
            [
                'glob',
                (value) => {
                    override(value, 1).files.push('src/**');
                },
                'src/**: new func-style exemption',
            ],
            [
                'tuple',
                (value) => {
                    override(value, 1).rules['func-style'] = [0];
                    override(value, 1).files.push('z.ts');
                },
                'z.ts: new func-style exemption',
            ],
            [
                'allow tuple',
                (value) => {
                    override(value, 1).rules['func-style'] = ['allow'];
                    override(value, 1).files.push('z.ts');
                },
                'z.ts: new func-style exemption',
            ],
            [
                'root',
                (value) => {
                    value.rules['promise/always-return'] = 'off';
                },
                'root setting for promise/always-return',
            ],
            [
                'scope',
                (value) => {
                    override(value, 0).excludeFiles = ['**/*.spec.ts', 'src/**'];
                },
                'preserve enforcing scope',
            ],
            [
                'type aware',
                (value) => {
                    value.options.typeAware = false;
                },
                'typeAware changed',
            ],
            [
                'plugins',
                (value) => {
                    value.plugins = ['typescript'];
                },
                'protected plugins',
            ],
            [
                'ignore',
                (value) => {
                    value.ignorePatterns.push('src/**');
                },
                'ignorePatterns may only shrink',
            ],
            [
                'extends',
                (value) => {
                    Object.assign(value, { extends: ['other.json'] });
                },
                'extends must remain empty',
            ],
        ];
        for (const [name, mutate, diagnostic] of cases) {
            const value = config();
            mutate(value);
            write('.oxlintrc.json', JSON.stringify(value));
            const actual = run();
            expect({ name, status: actual.status, matches: actual.stderr.includes(diagnostic) }).toEqual({
                name,
                status: 1,
                matches: true,
            });
        }
        const retired = config();
        retired.overrides.splice(1, 2);
        write('.oxlintrc.json', JSON.stringify(retired));
        expect(run()).toMatchObject({ status: 0, stderr: '' });
    });

    it('rejects a head-only config with a missing merge-base config', () => {
        dir = mkdtempSync(join(tmpdir(), 'native-exception-missing-'));
        const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 20_000 });
        git('init', '-q');
        writeFileSync(join(dir, 'eslint.size-baseline.mjs'), 'export const sizeBaselineFiles = [];\n');
        git('add', '-A');
        git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'base');
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        writeFileSync(join(dir, '.oxlintrc.json'), JSON.stringify(config()));
        const entry = pathToFileURL(resolve('scripts/checkSizeBaselineShrinks.ts')).href;
        const result = spawnSync(
            process.execPath,
            [
                '--input-type=module',
                '-e',
                `import { runSizeBaselineCheck } from ${JSON.stringify(entry)}; process.exitCode = await runSizeBaselineCheck(process.cwd());`,
            ],
            { cwd: dir, encoding: 'utf8', timeout: 20_000 }
        );
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('absent at merge base; cannot verify exemptions');
    });

    it('uses an explicit base instead of an origin/main merge base that equals HEAD', () => {
        dir = mkdtempSync(join(tmpdir(), 'native-exception-explicit-'));
        const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 20_000 });
        const write = (path: string, contents: string) => writeFileSync(join(dir, path), contents);
        const commit = (message: string) => {
            git('add', '-A');
            git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', message);
        };
        git('init', '-q');
        seedSizeExemptions(dir);
        write('oxlint-quality-baseline.json', '{}');
        write('.oxlintrc.json', JSON.stringify(config()));
        commit('base');
        const base = git('rev-parse', 'HEAD').trim();
        const head = config();
        override(head, 1).files.push('z.ts');
        write('.oxlintrc.json', JSON.stringify(head));
        commit('head adds exemption');
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');

        const entry = pathToFileURL(resolve('scripts/checkSizeBaselineShrinks.ts')).href;
        const run = (explicitBase?: string) => {
            const explicitArgument = explicitBase === undefined ? '' : `, ${JSON.stringify(explicitBase)}`;
            return spawnSync(
                process.execPath,
                [
                    '--input-type=module',
                    '-e',
                    `import { runSizeBaselineCheck } from ${JSON.stringify(entry)}; process.exitCode = await runSizeBaselineCheck(process.cwd()${explicitArgument});`,
                ],
                { cwd: dir, encoding: 'utf8', timeout: 20_000 }
            );
        };
        expect(run()).toMatchObject({ status: 0, stderr: '' });
        const explicit = run(base);
        expect(explicit.status).toBe(1);
        expect(explicit.stderr).toContain('z.ts: new func-style exemption');
    });
});
