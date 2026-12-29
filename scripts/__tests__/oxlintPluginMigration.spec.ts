import { spawnSync } from 'node:child_process';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    rmdirSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

import { clearCaches } from '@typescript-eslint/parser';
import { ESLint, type Linter } from 'eslint';
import { describe, expect, it, vi } from 'vitest';

import { readNativeSizeBaseline } from '../lintSizeCeilings';
import { buildEslintArgv, eslintEnvironment } from '../runLint.ts';

import { configuredSourdawRules } from './helpers/configuredSourdawRules.ts';
import { lintImportOrderParity } from './helpers/lintImportOrderParity.ts';
import {
    createLintWorkspace,
    lintBaselineMigratedRules,
    lintLegacyCoreRule,
    lintMigratedRules,
    lintNativeCoreRule,
    runProductionLint,
    withLintFixture,
} from './helpers/lintMigratedRules.ts';
import { lintOctalSyntax } from './helpers/lintOctalSyntax.ts';
import { withStockLintAlternatives } from './helpers/lintStockAlternatives.ts';
import { typeQueryLintFixtures } from './helpers/typeQueryLintFixtures.ts';

const sizeBaselineFiles = readNativeSizeBaseline(process.cwd());

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const cases = [
    ...typeQueryLintFixtures,
    {
        rule: 'sourdaw/no-foreign-store-write',
        filename: 'src/modules/Example/useCases/example.ts',
        invalid:
            "import { transportStore } from '#/modules/Transport/stores'; const alias = transportStore; alias.set({});",
        valid: "import { transportStore } from '#/modules/Transport/stores'; transportStore.get(); function apply(transportStore: { set(): void }) { transportStore.set(); }",
    },
    {
        rule: 'sourdaw/no-model-layer-upward-import',
        filename: 'src/modules/Example/models/Example.ts',
        invalid: "import { apply } from '../useCases/apply';",
        valid: "import { value } from './value';",
    },
    {
        rule: 'sourdaw/no-repository-usecase-import',
        filename: 'src/modules/Example/repositories/example.ts',
        invalid: "export const value = import('#/modules/Other/useCases');",
        valid: "export const value = import('#/modules/Other/events');",
    },
    {
        rule: 'sourdaw/no-usecase-repository-reexport',
        filename: 'src/modules/Example/useCases/example.ts',
        invalid: "export { read } from '../repositories/read';",
        valid: "import { read } from '../repositories/read'; export function apply() { return read(); }",
    },
    {
        rule: 'sourdaw/no-nonmodule-private-module-import',
        filename: 'src/app/example.ts',
        invalid: "import { value } from '#/modules/Other/models/value';",
        valid: "import { value } from '#/modules/Other/useCases';",
    },
    {
        rule: 'sourdaw/no-react-import-outside-ui',
        filename: 'src/app/example.ts',
        invalid: "import { useState } from 'react';",
        valid: 'export const value = 1;',
    },
    {
        rule: 'sourdaw/no-react-in-domain-logic',
        filename: 'src/modules/Example/useCases/example.ts',
        invalid: "import { useState } from 'react';",
        valid: 'export const value = 1;',
    },
    {
        rule: 'sourdaw/no-manual-memoization',
        filename: 'src/modules/Example/presentations/components/Example.tsx',
        invalid: "import { memo as wrap } from 'react'; export const Example = wrap(() => <div />);",
        valid: 'function wrap(component: () => unknown) { return component; } export const Example = wrap(() => <div />);',
    },
    {
        rule: 'sourdaw/no-namespace-import',
        filename: 'src/modules/Example/useCases/example.ts',
        invalid: "import * as library from 'library';",
        valid: "import * as z from 'zod';",
    },
    {
        rule: '@eslint-react/no-use-context',
        filename: 'src/modules/Example/presentations/components/Example.tsx',
        invalid:
            "import { createContext, useContext } from 'react'; const Context = createContext(1); export function Example() { return <div>{useContext(Context)}</div>; }",
        valid: "import { createContext, use } from 'react'; const Context = createContext(1); export function Example() { return <div>{use(Context)}</div>; }",
    },
    {
        rule: '@eslint-react/web-api-no-leaked-interval',
        filename: 'src/modules/Example/presentations/components/Example.tsx',
        invalid:
            "import { useEffect } from 'react'; export function Example() { useEffect(() => { setInterval(() => console.log('tick'), 1000); }, []); return <div />; }",
        valid: "import { useEffect } from 'react'; export function Example() { useEffect(() => { const timer = setInterval(() => console.log('tick'), 1000); return () => clearInterval(timer); }, []); return <div />; }",
    },
    {
        rule: '@eslint-react/dom-no-unsafe-iframe-sandbox',
        filename: 'src/app/Example.tsx',
        invalid: 'export const Example = () => <iframe sandbox="allow-scripts allow-same-origin" />;',
        valid: 'export const Example = () => <iframe sandbox="allow-scripts" />;',
    },
    {
        rule: '@eslint-react/jsx-no-comment-textnodes',
        filename: 'src/app/Example.tsx',
        invalid: 'export const Example = () => <div>// comment</div>;',
        valid: 'export const Example = () => <div>{/* comment */}</div>;',
    },
    {
        rule: 'react-hooks-js/rules-of-hooks',
        filename: 'src/app/Example.tsx',
        invalid:
            "import { useState } from 'react'; export function useExample(ready: boolean) { if (ready) { useState(0); } }",
        valid: "import { useState } from 'react'; export function useExample() { return useState(0); }",
    },
    {
        rule: 'react-hooks-js/purity',
        filename: 'src/app/Example.tsx',
        invalid: 'export function Example() { return <div>{Date.now()}</div>; }',
        valid: 'export function Example({ timestamp }: { timestamp: number }) { return <div>{timestamp}</div>; }',
    },
    {
        rule: 'react-hooks-js/immutability',
        filename: 'src/app/Example.tsx',
        invalid:
            'export function Example({ value }: { value: { count: number } }) { value.count = 1; return <div>{value.count}</div>; }',
        valid: 'export function Example({ value }: { value: { count: number } }) { return <div>{value.count + 1}</div>; }',
    },
    {
        rule: '@tanstack/query/exhaustive-deps',
        filename: 'src/app/query.ts',
        invalid:
            "import { useQuery } from '@tanstack/react-query'; export function useExample(identifier: string) { return useQuery({ queryKey: ['item'], queryFn: () => fetch(identifier) }); }",
        valid: "import { useQuery } from '@tanstack/react-query'; export function useExample(identifier: string) { return useQuery({ queryKey: ['item', identifier], queryFn: () => fetch(identifier) }); }",
    },
    {
        rule: '@tanstack/query/stable-query-client',
        filename: 'src/app/Example.tsx',
        invalid:
            "import { QueryClient } from '@tanstack/react-query'; export function Example() { const client = new QueryClient(); return <div>{String(client)}</div>; }",
        valid: "import { QueryClient } from '@tanstack/react-query'; const client = new QueryClient(); export function Example() { return <div>{String(client)}</div>; }",
    },
    {
        rule: '@tanstack/query/no-unstable-deps',
        filename: 'src/app/Example.tsx',
        invalid:
            "import { useEffect } from 'react'; import { useQuery } from '@tanstack/react-query'; export function useExample() { const query = useQuery({ queryKey: ['item'], queryFn: () => Promise.resolve(1) }); useEffect(() => console.log(query.data), [query]); }",
        valid: "import { useEffect } from 'react'; import { useQuery } from '@tanstack/react-query'; export function useExample() { const { data } = useQuery({ queryKey: ['item'], queryFn: () => Promise.resolve(1) }); useEffect(() => console.log(data), [data]); }",
    },
    {
        rule: '@tanstack/query/infinite-query-property-order',
        filename: 'src/app/query.ts',
        invalid:
            "import { useInfiniteQuery } from '@tanstack/react-query'; useInfiniteQuery({ queryKey: ['item'], getNextPageParam: () => undefined, queryFn: () => Promise.resolve(1), initialPageParam: 0 });",
        valid: "import { useInfiniteQuery } from '@tanstack/react-query'; useInfiniteQuery({ queryKey: ['item'], queryFn: () => Promise.resolve(1), getNextPageParam: () => undefined, initialPageParam: 0 });",
    },
    {
        rule: '@tanstack/query/mutation-property-order',
        filename: 'src/app/query.ts',
        invalid:
            "import { useMutation } from '@tanstack/react-query'; useMutation({ mutationFn: () => Promise.resolve(1), onSettled: () => undefined, onMutate: () => undefined });",
        valid: "import { useMutation } from '@tanstack/react-query'; useMutation({ mutationFn: () => Promise.resolve(1), onMutate: () => undefined, onSettled: () => undefined });",
    },
    {
        rule: '@stylistic/spaced-comment',
        filename: 'src/app/example.ts',
        invalid: '//comment\nexport const value = 1;',
        valid: '/// reference marker\n// # exception\n/* balanced */\nexport const value = 1;',
    },
    {
        rule: 'promise-js/no-return-wrap',
        filename: 'src/app/example.ts',
        invalid: 'task.then(value => Promise.resolve(value));',
        valid: 'values.map(value => Promise.resolve(value));',
    },
    {
        rule: 'jsx-a11y-x-js/interactive-supports-focus',
        filename: 'src/app/Example.tsx',
        invalid: 'export const Example = () => <div role="button" onClick={() => undefined} />;',
        valid: 'export const Example = () => <div role="button" tabIndex={0} onClick={() => undefined} />;',
    },
] as const;

type CoreMigrationCase = {
    rule: string;
    setting: Linter.RuleEntry;
    invalid: string;
    valid: string;
};

// These settings freeze the old contract rather than reading the migrated config.
const coreMigrationCases: CoreMigrationCase[] = [
    {
        rule: 'preserve-caught-error',
        setting: 'error',
        invalid: "try { work(); } catch (error) { throw new Error('failed'); }",
        valid: "try { work(); } catch (error) { throw new Error('failed', { cause: error }); }",
    },
    {
        rule: 'preserve-caught-error',
        setting: 'error',
        invalid: "try { work(); } catch (error) { throw new AggregateError([], 'failed', { cause: other }); }",
        valid: "try { work(); } catch (error) { function nested() { throw new Error('failed'); } }",
    },
    {
        rule: 'preserve-caught-error',
        setting: 'error',
        invalid:
            "try { work(); } catch (error) { { const error = other; throw new Error('failed', { cause: error }); } }",
        valid: "try { work(); } catch { throw new Error('failed'); }",
    },
    {
        rule: 'no-useless-computed-key',
        setting: 'error',
        invalid: "export const value = { ['key']: 1 };",
        valid: "export const value = { ['__proto__']: 1, [key]: 2 };",
    },
    {
        rule: 'no-useless-computed-key',
        setting: 'error',
        invalid: "class Value { ['key']() {} ['field'] = 1; }",
        valid: "class Value { ['constructor']() {} static ['prototype']() {} }",
    },
    {
        rule: 'max-lines',
        setting: ['error', { max: 600, skipBlankLines: true, skipComments: true }],
        invalid: Array.from({ length: 601 }, (_, index) => `export const value${index} = ${index};`).join('\n'),
        valid: Array.from({ length: 600 }, (_, index) => `// comment\nexport const value${index} = ${index};\n`).join(
            '\n'
        ),
    },
    {
        rule: 'max-lines-per-function',
        setting: ['error', { max: 100, skipBlankLines: true, skipComments: true, IIFEs: true }],
        invalid: `export function example() {\n${'    work();\n'.repeat(99)}}`,
        valid: `export function example() {\n${'    // comment\n\n    work();\n'.repeat(98)}}`,
    },
    {
        rule: 'max-lines-per-function',
        setting: ['error', { max: 100, skipBlankLines: true, skipComments: true, IIFEs: true }],
        invalid: `(function() {\n${'    work();\n'.repeat(99)}})();`,
        valid: `(function() {\n${'    work();\n'.repeat(98)}})();`,
    },
    {
        rule: 'max-depth',
        setting: ['error', 4],
        invalid: 'function example() { if (a) { if (b) { if (c) { if (d) { if (e) { work(); } } } } } }',
        valid: 'function example() { if (a) { if (b) { if (c) { if (d) { work(); } } } } }',
    },
    {
        rule: 'complexity',
        setting: ['error', 20],
        invalid: `function example() { ${'if (ready) { work(); } '.repeat(20)}}`,
        valid: `function example() { ${'if (ready) { work(); } '.repeat(19)}}`,
    },
];

// Keep real lint processes and their temporary workspace files in this one
// sequential suite. Each writer uses a private project so other workers cannot
// enumerate its transient files in the checkout.
describe('production Oxlint public-plugin migration', () => {
    it('keeps lint fixtures out of production source', () => {
        let path = '';
        withLintFixture('export enum Fruit { Apple }\n', 'src/modules/Example/useCases/example.ts', (fixture, root) => {
            path = fixture;
            expect(existsSync(fixture)).toBe(true);
            expect(relative(resolve('src'), fixture).startsWith('..')).toBe(true);
            const fixturePath = relative(root, fixture);
            expect(fixturePath).toMatch(/^src\/modules\/LintMigration-[^/]+\/useCases\/example\.ts$/);
            expect(existsSync(resolve(fixturePath))).toBe(false);
            const lint = spawnSync(
                resolve('node_modules/.bin/oxlint'),
                ['--config=.oxlint-plugins.json', '--threads=2', '--format=json', fixturePath],
                { cwd: root, encoding: 'utf8' }
            );
            expect(lint.status, lint.stderr).toBe(1);
            expect(lint.stdout).toContain('sourdaw(no-enum)');
        });
        expect(existsSync(path)).toBe(false);
    });

    it.each([undefined, 'true'])(
        'drops redundant no-octal only while physical inputs are rejected (CI=%s)',
        async (ci) => {
            vi.stubEnv('CI', ci);
            try {
                const { snapshots, script, outside } = await lintOctalSyntax();
                expect(snapshots.map((snapshot) => snapshot.extension)).toEqual([
                    'js',
                    'jsx',
                    'ts',
                    'tsx',
                    'mts',
                    'cts',
                ]);
                for (const snapshot of snapshots) {
                    expect(snapshot.project, snapshot.extension).toEqual(expect.stringContaining('lint-octal-'));
                }
                expect(script.project).toBe(false);
                const observed = snapshots.concat(script);
                for (const snapshot of observed) {
                    expect(snapshot.sourceType, snapshot.extension).toBe('module');
                    expect(snapshot.legacyOn, snapshot.extension).toEqual(snapshot.legacyOff);
                    expect(snapshot.legacyOff, snapshot.extension).toEqual([
                        expect.objectContaining({
                            fatal: true,
                            ruleId: null,
                            message: "Parsing error: Octal literals are not allowed. Use the syntax '0o12'.",
                        }),
                    ]);
                    expect(snapshot.modernOn, snapshot.extension).toEqual([]);
                    expect(snapshot.modernOff, snapshot.extension).toEqual([]);
                    // Numeric literals and string escapes are different parser restrictions.
                    expect(snapshot.escapeOn, snapshot.extension).toEqual(snapshot.escapeOff);
                    expect(snapshot.escapeOff, snapshot.extension).toEqual([
                        expect.objectContaining({
                            fatal: true,
                            ruleId: null,
                            message: expect.stringContaining('Octal escape'),
                        }),
                    ]);
                }
                expect(observed.map((snapshot) => snapshot.activeRule)).toEqual(Array(7).fill(undefined));
                expect(outside).toEqual([
                    { extension: 'mjs', activeRule: undefined },
                    { extension: 'cjs', activeRule: undefined },
                ]);
            } finally {
                vi.unstubAllEnvs();
            }
        },
        120_000
    );

    it.each([
        'src/app/parity.ts',
        'src/app/Parity.tsx',
        'src/app/Parity.jsx',
        'src/app/parity.d.ts',
        'scripts/parity.js',
        'src/app/parity.mts',
        'src/app/parity.cts',
        'server/parity.ts',
        'tests/e2e/parity.ts',
    ])(
        'preserves frozen import ranking, JSON resolver fallback and cofix bytes on %s',
        (filename) => {
            const result = lintImportOrderParity(filename);
            const messages = (entries: typeof result.baselineCheck.messages, orderOnly = false) => {
                const relevant = entries.filter((entry) => !orderOnly || entry.ruleId?.endsWith('/order'));
                const normalized = relevant.map((entry) => ({
                    ...entry,
                    ruleId: entry.ruleId?.replace('import-x-js/', 'import-x/'),
                }));
                const ordered = normalized.sort((left, right) => left.message.localeCompare(right.message));
                return ordered;
            };
            expect(result.baselineCheck.status, result.baselineCheck.output).toBe(1);
            expect(
                result.baselineCheck.messages.every((message) =>
                    ['import-x/order', 'prettier/prettier'].includes(message.ruleId ?? '')
                )
            ).toBe(true);
            expect(messages(result.jsonCheck.messages)).toEqual(messages(result.baselineCheck.messages));
            expect(messages(result.canonicalCheck.messages)).toEqual(messages(result.baselineCheck.messages));
            expect(messages(result.oxlintCheck.messages)).toEqual(messages(result.baselineCheck.messages, true));
            expect(messages(result.productionCheck.messages, true)).toEqual(
                messages(result.baselineCheck.messages, true)
            );
            for (const fixed of [result.baselineFix, result.jsonFix, result.canonicalFix, result.repeated]) {
                expect(fixed.status, fixed.output).toBe(0);
                expect(fixed.text).toBe(result.baselineFix.text);
            }
            for (const checked of [result.finalCheck, result.finalOxlint]) {
                expect(checked.status, checked.output).toBe(0);
                expect(checked.messages).toEqual([]);
            }
            expect(messages(result.finalProduction.messages, true)).toEqual([]);
            const fixed = result.baselineFix.text;
            expect(fixed.indexOf("'#/utils/base64'")).toBeLessThan(fixed.indexOf("'../parent'"));
            expect(fixed.indexOf("'#/lint-parity-unknown'")).toBeGreaterThan(fixed.indexOf("'./index'"));
            expect(fixed.indexOf("'./alpha'")).toBeLessThan(fixed.indexOf("'./Zoo'"));
            expect(fixed.indexOf("'react'")).toBeLessThan(fixed.indexOf("'zod'"));
            if (!filename.startsWith('server/')) {
                expect(result.noNodeFix.status, result.noNodeFix.output).toBe(0);
                expect(result.noNodeFix.text).not.toBe(fixed);
            }
        },
        120_000
    );

    it('checks canonical import directives and converges the real production cofix route without changing budgets', () => {
        const input =
            "import { join } from 'node:path';\nimport {readFileSync} from 'node:fs';\n\nexport {join,readFileSync};\n";
        const budget = readFileSync('eslint-suppressions.json');
        const rejected = runProductionLint(input, 'scripts/example.ts');
        expect(rejected.status, rejected.output).toBe(1);
        expect(rejected.output).toContain('import-x-js(order)');
        const fixed = runProductionLint(input, 'scripts/example.ts', true);
        expect(fixed.status, fixed.output).toBe(0);
        expect(fixed.text).toBe(
            "import { readFileSync } from 'node:fs';\nimport { join } from 'node:path';\n\nexport { join, readFileSync };\n"
        );
        const repeated = runProductionLint(fixed.text, 'scripts/example.ts', true);
        expect(repeated.status, repeated.output).toBe(0);
        expect(repeated.text).toBe(fixed.text);
        expect(runProductionLint(fixed.text, 'scripts/example.ts').status).toBe(0);
        const directive =
            '/* eslint-disable import-x-js/order -- Canonical directive. */\n' +
            "import { join } from 'node:path';\nimport { readFileSync } from 'node:fs';\n\nexport { join, readFileSync };\n" +
            '/* eslint-enable import-x-js/order */\n';
        for (const fix of [false, true]) {
            const accepted = runProductionLint(directive, 'scripts/example.ts', fix);
            expect(accepted.status, accepted.output).toBe(0);
            expect(accepted.text).toBe(directive);
            for (const prefix of ['import-x', 'import-x-js']) {
                const inactive = runProductionLint(
                    `// eslint-disable-next-line ${prefix}/no-unresolved -- Known inactive rule.\nexport const value = 1;\n`,
                    'scripts/example.ts',
                    fix
                );
                expect(inactive.status, inactive.output).toBe(0);
                const unknown = runProductionLint(
                    `// eslint-disable-next-line ${prefix}/not-a-rule -- Unknown rule.\nexport const value = 1;\n`,
                    'scripts/example.ts',
                    fix
                );
                expect(unknown.status, unknown.output).toBe(1);
                expect(unknown.output).toContain(`Definition for rule '${prefix}/not-a-rule' was not found`);
            }
        }
        expect(readFileSync('eslint-suppressions.json')).toEqual(budget);
    }, 180_000);

    it('reports canonical import order on the Oxlint-only JavaScript route', () => {
        const input =
            "import { join } from 'node:path';\nimport {readFileSync} from 'node:fs';\n\nexport {join,readFileSync};\n";
        const rejected = runProductionLint(input, 'scripts/example.js');
        expect(rejected.status, rejected.output).toBe(1);
        expect(rejected.output).toContain('import-x-js(order)');
        expect(rejected.output).toContain('lint: oxlint-plugins failed');
        expect(rejected.output).not.toContain('lint: eslint started');
    }, 180_000);

    it('runs stock Prettier through the public plugin API with identical formatting and stable second fixes', () => {
        withStockLintAlternatives('export const value={count:1}', (probe) => {
            const rejected = probe.oxlint({ subject: 'format', fix: false });
            expect(rejected.status, rejected.output).toBe(1);
            expect(rejected.messages.map((message) => message.ruleId)).toContain('prettier/prettier');
            const baseline = probe.eslint({ subject: 'format', fix: true });
            expect(baseline.status, baseline.output).toBe(0);
            expect(baseline.text).toBe('export const value = { count: 1 };\n');
            probe.reset();
            const fixed = probe.oxlint({ subject: 'format', fix: true });
            expect(fixed.status, fixed.output).toBe(0);
            expect(fixed.text).toBe(baseline.text);
            const repeated = probe.oxlint({ subject: 'format', fix: true });
            expect(repeated.status, repeated.output).toBe(0);
            expect(repeated.text).toBe(fixed.text);
            const checked = probe.oxlint({ subject: 'format', fix: false });
            expect(checked.status, checked.output).toBe(0);
            expect(checked.messages).toEqual([]);
        });
    }, 60_000);

    it.each([
        '/* eslint-disable import-x/order -- Historical rule ID. */\n' +
            "import sibling from './sibling';\n\nimport { basename } from 'node:path';\n\nexport const value = basename(sibling);\n",
        "import { resolve } from 'node:path';\n" +
            '// eslint-disable-next-line import-x/order -- Historical rule ID.\n' +
            "import { readFileSync } from 'node:fs';\nexport const value = readFileSync(resolve('test'));\n",
    ])(
        'makes the canonical import alias migration boundary explicit for historical directive IDs: %s',
        (input) => {
            withStockLintAlternatives(input, (probe) => {
                for (const fix of [false, true]) {
                    for (const jsonResolver of [false, true]) {
                        probe.reset();
                        const baseline = probe.eslint({ subject: 'imports', fix, jsonResolver });
                        expect(baseline.status, baseline.output).toBe(0);
                        expect(baseline.messages).toEqual([]);
                        expect(baseline.text).toBe(input);
                    }
                    probe.reset();
                    const candidate = probe.oxlint({ subject: 'imports', fix });
                    if (fix) {
                        expect(candidate.status, candidate.output).toBe(0);
                        expect(candidate.text).not.toBe(input);
                    } else {
                        expect(candidate.status, candidate.output).toBe(1);
                        expect(candidate.messages.map((message) => message.ruleId)).toContain('import-x-js/order');
                    }
                    const renamed = input.replaceAll('import-x/order', 'import-x-js/order');
                    probe.reset(renamed);
                    const control = probe.oxlint({ subject: 'imports', fix });
                    expect(control.status, control.output).toBe(0);
                    expect(control.messages).toEqual([]);
                    expect(control.text).toBe(renamed);
                }
            });
        },
        60_000
    );

    it('keeps known import directives valid and rejects unknown IDs through the original ESLint registration', () => {
        withStockLintAlternatives('', (probe) => {
            for (const fix of [false, true]) {
                for (const rule of ['import-x/no-unresolved', 'import-x/not-a-rule']) {
                    probe.reset(
                        `// eslint-disable-next-line ${rule} -- Directive validation.\nexport const value = 1;\n`
                    );
                    const result = probe.eslint({ subject: 'imports', fix });
                    expect(result.status, result.output).toBe(rule.endsWith('not-a-rule') ? 1 : 0);
                    expect(result.messages.map((message) => message.ruleId)).toEqual(
                        rule.endsWith('not-a-rule') ? [rule] : []
                    );
                }
            }
        });
    }, 60_000);

    it('retains the shared ESLint loop because stock native and Prettier fixes do not converge after next-line scope moves', () => {
        const input =
            '// eslint-disable-next-line no-useless-computed-key -- Controlled suppression scope probe.\n' +
            "export function example() { return { ['key']: 1 }; }\n";
        const suppression = input.slice(0, input.indexOf('\n') + 1);
        const formatted = `${suppression}export function example() {\n    return { ['key']: 1 };\n}\n`;
        withStockLintAlternatives(input, (probe) => {
            const baseline = probe.eslint({ subject: 'computed', fix: true });
            expect(baseline.status, baseline.output).toBe(0);
            expect(baseline.text).toBe(formatted.replace("['key']", 'key'));
            expect(probe.eslint({ subject: 'computed', fix: true }).text).toBe(baseline.text);
            expect(probe.eslint({ subject: 'computed', fix: false }).status).toBe(0);
            probe.reset();
            const beforeFormatting = probe.eslint({ subject: 'computed', fix: true, prettier: false });
            expect(beforeFormatting.status, beforeFormatting.output).toBe(0);
            expect(beforeFormatting.text).toBe(input);
            const first = probe.oxlint({ subject: 'computed', fix: true });
            expect(first.status, first.output).toBe(0);
            expect(first.text).toBe(formatted);
            const firstCheck = probe.oxlint({ subject: 'computed', fix: false });
            expect(firstCheck.status, firstCheck.output).toBe(1);
            expect(firstCheck.messages.map((message) => message.ruleId)).toEqual(['eslint/no-useless-computed-key']);
            const second = probe.oxlint({ subject: 'computed', fix: true });
            expect(second.status, second.output).toBe(0);
            expect(second.text).toBe(formatted.replace("['key']", "'key'"));
            const secondCheck = probe.oxlint({ subject: 'computed', fix: false });
            expect(secondCheck.status, secondCheck.output).toBe(1);
            expect(secondCheck.messages.map((message) => message.ruleId)).toEqual(['prettier/prettier']);
        });
    }, 60_000);

    it.each(coreMigrationCases)(
        'preserves the frozen ESLint $rule contract in the production Oxlint config',
        ({ rule, setting, invalid, valid }) => {
            expect(lintLegacyCoreRule(invalid, rule, setting)).not.toEqual([]);
            expect(lintLegacyCoreRule(valid, rule, setting)).toEqual([]);
            const rejected = lintMigratedRules(invalid);
            expect(rejected.status, rejected.output).toBe(1);
            expect(
                rejected.messages.filter((message) => message.ruleId === `eslint/${rule}`),
                rejected.output
            ).not.toEqual([]);
            const accepted = lintMigratedRules(valid);
            expect(
                accepted.messages.filter((message) => message.ruleId === `eslint/${rule}`),
                accepted.output
            ).toEqual([]);
        },
        120_000
    );

    it('keeps the native size warning baseline identical to the canonical burn-down list', () => {
        const config: unknown = JSON.parse(readFileSync('.oxlint-plugins.json', 'utf8'));
        if (!isRecord(config) || !Array.isArray(config.overrides)) {
            throw new Error('The public Oxlint config has no overrides');
        }
        const baselines = config.overrides.filter((entry: unknown) => {
            if (!isRecord(entry) || !isRecord(entry.rules)) {
                return false;
            }
            const setting = entry.rules['max-lines'];
            return (Array.isArray(setting) ? setting[0] : setting) === 'warn';
        });
        expect(baselines.length).toBeLessThanOrEqual(1);
        const baseline = baselines[0];
        if (baseline !== undefined && (!isRecord(baseline) || !isRecord(baseline.rules))) {
            throw new Error('The native size warning baseline is invalid');
        }
        const rules = {
            'max-lines': ['warn', { max: 600, skipBlankLines: true, skipComments: true }],
            'max-lines-per-function': ['warn', { max: 100, skipBlankLines: true, skipComments: true, IIFEs: true }],
            'max-depth': ['warn', 4],
            complexity: ['warn', 20],
        };
        expect(baseline?.files ?? []).toEqual(sizeBaselineFiles);
        expect(baseline?.rules).toEqual(baseline === undefined ? undefined : rules);
    });

    it('runs the native and cofix configurations after the last warning override is retired', () => {
        const root = createLintWorkspace();
        try {
            const path = join(root, '.oxlint-plugins.json');
            const config = JSON.parse(readFileSync(path, 'utf8'));
            config.overrides = config.overrides.filter((entry: { rules?: Record<string, unknown> }) => {
                const setting = entry.rules?.['max-lines'];
                return (Array.isArray(setting) ? setting[0] : setting) !== 'warn';
            });
            writeFileSync(path, JSON.stringify(config));
            mkdirSync(join(root, 'src/app'), { recursive: true });
            const fixture = join(root, 'src/app/retired-size.ts');
            writeFileSync(
                fixture,
                'export function f(a: boolean) { if (a) { if (a) { if (a) { if (a) { if (a) return 1; } } } } return 0; }\n'
            );
            const native = spawnSync(
                resolve('node_modules/.bin/oxlint'),
                ['--config=.oxlint-plugins.json', '--threads=2', '--format=json', fixture],
                { cwd: root, encoding: 'utf8', timeout: 60_000 }
            );
            expect(native.status, native.stderr).toBe(1);
            const result = JSON.parse(native.stdout);
            expect(
                result.diagnostics.some(
                    (item: { code: string; severity: string }) =>
                        item.code.includes('max-depth') && item.severity === 'error'
                )
            ).toBe(true);
            const query =
                "import { ESLint } from 'eslint'; const config = await new ESLint().calculateConfigForFile('src/app/retired-size.ts'); console.log(JSON.stringify(config.rules['max-depth']));";
            const cofix = spawnSync(process.execPath, ['--input-type=module', '-e', query], {
                cwd: root,
                encoding: 'utf8',
                timeout: 60_000,
                env: eslintEnvironment(process.env, true),
            });
            expect(cofix.status, cofix.stderr).toBe(0);
            expect(JSON.parse(cofix.stdout)[0]).toBe(2);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }, 120_000);

    it.each(
        coreMigrationCases
            .map((fixture, index) => ({ ...fixture, index }))
            .filter(({ rule }) => ['max-lines', 'max-lines-per-function', 'max-depth', 'complexity'].includes(rule))
    )(
        'preserves baseline warning boundary for $rule (frozen case $index)',
        ({ rule, invalid, valid }) => {
            const rejected = lintBaselineMigratedRules(invalid);
            const warnings = rejected.messages.filter((message) => message.ruleId === `eslint/${rule}`);
            const baselineSeverity = sizeBaselineFiles.length === 0 ? 'error' : 'warning';
            expect(warnings, rejected.output).not.toEqual([]);
            expect(
                warnings.map((message) => message.severity),
                rejected.output
            ).toEqual(warnings.map(() => baselineSeverity));
            expect(rejected.status, rejected.output).toBe(sizeBaselineFiles.length === 0 ? 1 : 0);
            const accepted = lintBaselineMigratedRules(valid);
            expect(
                accepted.messages.filter((message) => message.ruleId === `eslint/${rule}`),
                accepted.output
            ).toEqual([]);
            expect(accepted.status, accepted.output).toBe(0);
        },
        120_000
    );

    it.each(coreMigrationCases)(
        'honors the original explicit disable ID for $rule',
        ({ rule, invalid }) => {
            const result = lintMigratedRules(`/* eslint-disable ${rule} */\n${invalid}`);
            expect(
                result.messages.filter((message) => message.ruleId === `eslint/${rule}`),
                result.output
            ).toEqual([]);
        },
        60_000
    );

    it.each([
        'src/modules/Example/example.spec.ts',
        'src/modules/Example/example.test.ts',
        'src/modules/Example/setupTests.ts',
        'src/modules/Example/example.mock.ts',
        'src/modules/Example/__tests__/helper.ts',
        'src/modules/Example/testing/helper.ts',
        'tests/e2e/example.ts',
        'scripts/example.mjs',
    ])(
        'keeps all size and complexity exemptions for %s',
        (filename) => {
            const invalid = coreMigrationCases.filter(({ rule }) =>
                ['max-lines', 'max-lines-per-function', 'max-depth', 'complexity'].includes(rule)
            );
            for (const fixture of invalid) {
                const result = lintMigratedRules(fixture.invalid, filename);
                expect(
                    result.messages.filter((message) => message.ruleId === `eslint/${fixture.rule}`),
                    result.output
                ).toEqual([]);
            }
        },
        120_000
    );

    it.each([
        ['preserve-caught-error', "try { JSON.parse('bad'); } catch (error) { throw new Error(String(error)); }\n"],
        ['no-useless-computed-key', "export const value = { ['key']: 1 };\n"],
        [
            'max-lines',
            `${Array.from({ length: 601 }, (_, index) => `export const value${index} = ${index};`).join('\n')}\n`,
        ],
        ['max-lines-per-function', `export function example() {\n${'    Math.random();\n'.repeat(99)}}\n`],
        [
            'max-depth',
            'export function example(a: boolean, b: boolean, c: boolean, d: boolean, e: boolean) { if (a) { if (b) { if (c) { if (d) { if (e) { Math.random(); } } } } } }\n',
        ],
        ['complexity', `export function example(ready: boolean) { ${'if (ready) { Math.random(); } '.repeat(20)}}\n`],
    ])(
        'fails the actual production route on %s before ESLint starts',
        (rule, invalid) => {
            const filename = 'scripts/example.ts';
            const rejected = runProductionLint(invalid, filename);
            expect(rejected.status, rejected.output).toBe(1);
            expect(rejected.output).toContain(`eslint(${rule})`);
            expect(rejected.output).toContain('lint: oxlint-plugins failed');
            expect(rejected.output).not.toContain('lint: eslint started');
        },
        180_000
    );

    it.each([
        ['preserve-caught-error', "try { JSON.parse('bad'); } catch (error) { throw new Error(String(error)); }\n"],
        ['no-useless-computed-key', "export const value = { ['key']: 1 };\n"],
    ])(
        'fails the actual production Oxlint-only JavaScript route on %s',
        (rule, invalid) => {
            const rejected = runProductionLint(invalid, 'scripts/example.js');
            expect(rejected.status, rejected.output).toBe(1);
            expect(rejected.output).toContain(`eslint(${rule})`);
            expect(rejected.output).toContain('lint: oxlint-plugins failed');
            expect(rejected.output).not.toContain('lint: eslint started');
        },
        180_000
    );

    it('converges computed-key fixes with final formatting and rechecks unchanged bytes', () => {
        const fixed = runProductionLint("export const value={['key']:1}\n", 'scripts/example.ts', true);
        expect(fixed.status, fixed.output).toBe(0);
        expect(fixed.text).toBe('export const value = { key: 1 };\n');
        const repeated = runProductionLint(fixed.text, 'scripts/example.ts', true);
        expect(repeated.status, repeated.output).toBe(0);
        expect(repeated.text).toBe(fixed.text);
        const checked = runProductionLint(fixed.text, 'scripts/example.ts');
        expect(checked.status, checked.output).toBe(0);
    }, 180_000);

    it('fixes computed keys exposed beyond their next-line directive by formatting', () => {
        const input =
            '// eslint-disable-next-line no-useless-computed-key -- Controlled suppression scope probe.\n' +
            "export function example() { return { ['key']: 1 }; }\n";
        const fixed = runProductionLint(input, 'scripts/example.ts', true);
        expect(fixed.status, fixed.output).toBe(0);
        expect(fixed.text).toContain('    return { key: 1 };');
        expect(fixed.text).not.toContain("['key']");
        const checked = runProductionLint(fixed.text, 'scripts/example.ts');
        expect(checked.status, checked.output).toBe(0);
    }, 180_000);

    it('reports caught-error loss on final formatted bytes beyond a next-line directive', () => {
        const input =
            '// eslint-disable-next-line preserve-caught-error -- Controlled suppression scope probe.\n' +
            "try { JSON.parse('bad'); } catch (error) { throw new Error(String(error)); }\n";
        const fixed = runProductionLint(input, 'scripts/example.ts', true);
        expect(fixed.text).toContain('    throw new Error(String(error));');
        expect(fixed.status, fixed.output).toBe(1);
        expect(fixed.output).toContain('preserve-caught-error');
    }, 180_000);

    it('preserves allowed computed TypeScript type members', () => {
        const code = "export type Value = { ['key']: number }; export interface Other { ['field']: number }";
        expect(lintLegacyCoreRule(code, 'no-useless-computed-key', 'error')).toEqual([]);
        const result = lintMigratedRules(code);
        expect(
            result.messages.filter((message) => message.ruleId === 'eslint/no-useless-computed-key'),
            result.output
        ).toEqual([]);
    }, 120_000);

    it('retains id-length because the native candidate rejects an allowed TypeScript alias', () => {
        const code = 'export type o = string;';
        // o is absent from the existing exception list; core ESLint ignores type aliases.
        const setting: Linter.RuleEntry = ['error', { min: 2, properties: 'never' }];
        expect(lintLegacyCoreRule(code, 'id-length', setting)).toEqual([]);
        const candidate = lintNativeCoreRule(code, 'id-length', setting);
        expect(candidate.status, candidate.output).toBe(1);
        expect(candidate.messages.map((message) => message.ruleId)).toContain('eslint/id-length');
    }, 120_000);

    it('retains consistent-return in ESLint while native also flags void-valued returns', () => {
        const rejected = lintNativeCoreRule(
            'export function example(ready: boolean) { if (ready) { return 1; } }',
            'typescript/consistent-return',
            'error',
            true
        );
        expect(rejected.status, rejected.output).toBe(1);
        expect(
            rejected.messages.some((message) => message.ruleId.endsWith('/consistent-return')),
            rejected.output
        ).toBe(true);
        const code =
            'function stop(): void {} export function example(ready: boolean) { if (ready) { return stop(); } }';
        expect(lintLegacyCoreRule(code, 'consistent-return', 'error')).not.toEqual([]);
        const candidate = lintNativeCoreRule(code, 'typescript/consistent-return', 'error', true);
        expect(candidate.status, candidate.output).toBe(1);
        expect(
            candidate.messages.some((message) => message.ruleId.endsWith('/consistent-return')),
            candidate.output
        ).toBe(true);
    }, 120_000);

    it('retains ESLint budgets because native fixes prune stale counts and allow a missing file', () => {
        const directory = mkdtempSync(join(tmpdir(), 'lint-native-suppression-gap-'));
        const suppression = join(directory, 'oxlint-suppressions.json');
        const fixture = join(directory, 'fixture.js');
        const run = (fix: boolean) => {
            const args = ['--config=.oxlintrc.json', '--threads=2', '--format=json'];
            if (fix) {
                args.push('--fix');
            }
            args.push('fixture.js');
            return spawnSync(resolve('node_modules/.bin/oxlint'), args, {
                cwd: directory,
                encoding: 'utf8',
                timeout: 60_000,
            });
        };
        try {
            writeFileSync(
                join(directory, '.oxlintrc.json'),
                JSON.stringify({
                    categories: {
                        correctness: 'off',
                        suspicious: 'off',
                        pedantic: 'off',
                        perf: 'off',
                        style: 'off',
                        restriction: 'off',
                        nursery: 'off',
                    },
                    rules: { 'no-void': ['error', { allowAsStatement: true }] },
                })
            );
            writeFileSync(fixture, 'export const value = void 0;\n');
            writeFileSync(join(directory, 'other.js'), 'export const other = void 1;\n');
            const budget = JSON.stringify({
                'fixture.js': { 'no-void': { count: 2 } },
                'other.js': { 'no-void': { count: 1 } },
            });
            writeFileSync(suppression, budget);
            const checked = run(false);
            expect(checked.error).toBeUndefined();
            expect(checked.status, checked.stdout + checked.stderr).toBe(1);
            expect(checked.stdout).toContain('suppressions that do not occur anymore');
            expect(readFileSync(suppression, 'utf8')).toBe(budget);
            const fixed = run(true);
            expect(fixed.error).toBeUndefined();
            expect(fixed.status, fixed.stdout + fixed.stderr).toBe(0);
            expect(JSON.parse(readFileSync(suppression, 'utf8'))).toEqual({
                'fixture.js': { 'no-void': { count: 1 } },
                'other.js': { 'no-void': { count: 1 } },
            });
            unlinkSync(suppression);
            writeFileSync(fixture, 'export const value = 1;\n');
            const missing = run(false);
            expect(missing.error).toBeUndefined();
            expect(missing.status, missing.stdout + missing.stderr).toBe(0);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 120_000);

    const suppressionLintChildTimeout = 120_000;

    it.each([false, true])(
        'enforces retained bulk suppression budgets through the production ESLint CLI (fix=%s)',
        (fix) => {
            const rule = '@eslint-react/no-array-index-key';
            const oneViolation =
                'export function Example() {\n    return [1].map((value, index) => <div key={index}>{value}</div>);\n}\n';
            const twoViolations =
                'export function Example() {\n    return [1].map((value, index) => <div key={index}><span key={index}>{value}</span></div>);\n}\n';
            const noViolation =
                'export function Example() {\n    return [1].map((value) => <div key={value}>{value}</div>);\n}\n';
            withLintFixture(oneViolation, 'src/app/Example.tsx', (fixture, root) => {
                const directory = mkdtempSync(join(tmpdir(), 'lint-migration-suppressions-'));
                const suppressionsFile = join(directory, 'eslint-suppressions.json');
                const budget = JSON.stringify({ [relative(root, fixture)]: { [rule]: { count: 1 } } });
                const run = (text: string, target = fixture) => {
                    writeFileSync(target, text);
                    const argv = buildEslintArgv({ fix, full: false }, [target]);
                    const location = argv.indexOf('--suppressions-location');
                    expect(location).toBeGreaterThan(0);
                    expect(argv[location + 1]).toBe('eslint-suppressions.json');
                    expect(argv).not.toContain('--pass-on-unpruned-suppressions');
                    argv[location + 1] = suppressionsFile;
                    const result = spawnSync('pnpm', argv, {
                        cwd: root,
                        encoding: 'utf8',
                        timeout: suppressionLintChildTimeout,
                        env: { ...eslintEnvironment(process.env, fix), pnpm_config_verify_deps_before_run: 'false' },
                    });
                    expect(result.error).toBeUndefined();
                    expect(readFileSync(suppressionsFile, 'utf8')).toBe(budget);
                    return { status: result.status, output: result.stdout + result.stderr };
                };
                try {
                    const missingArgv = buildEslintArgv({ fix, full: false }, [fixture]);
                    const location = missingArgv.indexOf('--suppressions-location');
                    missingArgv[location + 1] = suppressionsFile;
                    const missing = spawnSync('pnpm', missingArgv, {
                        cwd: root,
                        encoding: 'utf8',
                        timeout: suppressionLintChildTimeout,
                        env: { ...eslintEnvironment(process.env, fix), pnpm_config_verify_deps_before_run: 'false' },
                    });
                    expect(missing.error).toBeUndefined();
                    expect(missing.status, missing.stdout + missing.stderr).toBe(2);
                    expect(missing.stdout + missing.stderr).toContain('The suppressions file does not exist');
                    writeFileSync(suppressionsFile, budget);
                    const accepted = run(oneViolation);
                    expect(accepted.status, accepted.output).toBe(0);
                    const excess = run(twoViolations);
                    expect(excess.status, excess.output).toBe(1);
                    expect(excess.output).toContain(rule);
                    const unused = run(noViolation);
                    expect(unused.status, unused.output).toBe(2);
                    expect(unused.output).toContain('suppression');
                    const unrecorded = withLintFixture(
                        oneViolation,
                        'src/app/Unrecorded.tsx',
                        (target) => run(oneViolation, target),
                        root
                    );
                    expect(unrecorded.status, unrecorded.output).toBe(1);
                    expect(unrecorded.output).toContain(rule);
                } finally {
                    rmSync(directory, { recursive: true, force: true });
                }
            });
        },
        5 * suppressionLintChildTimeout + 60_000
    );

    it.each(cases)(
        'preserves $rule invalid and valid behavior',
        ({ rule, filename, invalid, valid }) => {
            const rejected = lintMigratedRules(invalid, filename);
            expect(
                rejected.messages.filter((message) => message.ruleId === rule),
                rejected.output
            ).not.toEqual([]);
            expect(rejected.status).toBe(1);
            const accepted = lintMigratedRules(valid, filename);
            expect(
                accepted.messages.filter((message) => message.ruleId === rule),
                accepted.output
            ).toEqual([]);
        },
        60_000
    );

    it.each([
        ['sourdaw/no-enum', 'enum Fruit { Apple }'],
        ['promise-js/no-return-wrap', 'task.then(value => Promise.resolve(value));'],
        [
            'jsx-a11y-x-js/interactive-supports-focus',
            'export const Example = () => <div role="button" onClick={() => undefined} />;',
        ],
        ['react-hooks-js/purity', 'export function Example() { return <div>{Date.now()}</div>; }'],
    ])(
        'honors explicit inline suppression for %s',
        (rule, code) => {
            const filename =
                rule.includes('purity') || rule.includes('focus') ? 'src/app/Example.tsx' : 'src/app/example.ts';
            expect(lintMigratedRules(code, filename).messages.some((message) => message.ruleId === rule)).toBe(true);
            const suppressed = lintMigratedRules(`// eslint-disable-next-line ${rule}\n${code}`, filename);
            expect(
                suppressed.messages.filter((message) => message.ruleId === rule),
                suppressed.output
            ).toEqual([]);
        },
        60_000
    );

    it.each([false, true])(
        'accepts inactive legacy plugin directives (fix=%s)',
        (fix) => {
            const input =
                '// eslint-disable-next-line react-hooks/rules-of-hooks, promise/no-return-wrap, jsx-a11y-x/no-noninteractive-tabindex -- Preserve inactive legacy directives.\n' +
                'export const value = 1;\n';
            const result = runProductionLint(input, 'scripts/example.ts', fix);
            expect(result.status, result.output).toBe(0);
            expect(result.text).toBe(input);
            expect(result.output).toContain('lint: eslint passed');
            expect(result.output).toContain('lint: oxlint-plugins passed');
        },
        180_000
    );

    it.each([false, true])(
        'rejects unknown legacy plugin rule directives (fix=%s)',
        (fix) => {
            const input =
                '// eslint-disable-next-line react-hooks/not-a-real-rule -- Unknown rules must remain errors.\n' +
                'export const value = 1;\n';
            const result = runProductionLint(input, 'scripts/example.ts', fix);
            expect(result.status, result.output).toBe(1);
            expect(result.output).toContain("Definition for rule 'react-hooks/not-a-real-rule' was not found");
            expect(result.output).toContain('lint: eslint failed');
        },
        180_000
    );

    it.each(['scripts/example.ts', 'src/app/example.ts', 'tests/e2e/example.ts', 'server/example.ts'])(
        'keeps Prettier diagnostics and fixes on ESLint-covered %s',
        (filename) => {
            const input = 'export const value=1';
            const expected = 'export const value = 1;\n';
            const rejected = runProductionLint(input, filename);
            expect(rejected.status, rejected.output).toBe(1);
            expect(rejected.output).toContain('prettier/prettier');
            const fixed = runProductionLint(input, filename, true);
            expect(fixed.text).toBe(expected);
            expect(fixed.status, fixed.output).toBe(0);
        },
        180_000
    );

    it('keeps Prettier diagnostics and fixes on the ESLint-covered tooling .mjs target', async () => {
        const root = createLintWorkspace();
        try {
            const input = 'export const value=1';
            const expected = 'export const value = 1;\n';
            const filePath = join(root, 'scripts/lint/sourdaw.mjs');
            const [rejected] = await new ESLint({ cwd: root }).lintText(input, { filePath });
            expect(rejected?.messages).toEqual(
                expect.arrayContaining([expect.objectContaining({ ruleId: 'prettier/prettier' })])
            );
            const [fixed] = await new ESLint({ cwd: root, fix: true }).lintText(input, { filePath });
            expect(fixed?.output).toBe(expected);
            expect(fixed?.messages).toEqual([]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }, 120_000);

    it.each([
        'scripts/example.js',
        'scripts/example.mjs',
        'scripts/example.cjs',
        'src/app/example.mts',
        'src/app/example.cts',
    ])(
        'leaves Prettier diagnostics and fixes off non-ESLint target %s',
        (filename) => {
            const input = filename.endsWith('.cjs') ? 'module.exports={value:1}' : 'export const value=1';
            const rejected = runProductionLint(input, filename);
            expect(rejected.status, rejected.output).toBe(0);
            expect(rejected.output).not.toContain('lint: eslint started');
            expect(rejected.output).not.toContain('prettier/prettier');
            const fixed = runProductionLint(input, filename, true);
            expect(fixed.status, fixed.output).toBe(0);
            expect(fixed.text).toBe(input);
        },
        180_000
    );

    it('keeps JSX-only custom effects and test exemptions exact', () => {
        const code = 'useEffect(() => { setValue(value); }, [value]);';
        const rule = 'sourdaw/no-useeffect-derived-state';
        expect(
            lintMigratedRules(code, 'src/modules/Example/presentations/hooks/useExample.tsx').messages.some(
                (message) => message.ruleId === rule
            )
        ).toBe(true);
        expect(
            lintMigratedRules(code, 'src/modules/Example/presentations/hooks/useExample.ts').messages.filter(
                (message) => message.ruleId === rule
            )
        ).toEqual([]);
        expect(
            lintMigratedRules(code, 'src/modules/Example/presentations/hooks/useExample.spec.tsx').messages.filter(
                (message) => message.ruleId === rule
            )
        ).toEqual([]);
    }, 60_000);

    it('checks the final formatted size during automatic fixes', () => {
        const values = Array.from({ length: 110 }, (_, index) => `'long-value-${index}'`).join(',');
        const input = `export function expand() { const values = [${values}]; return values; }\n`;
        expect(input.split('\n')).toHaveLength(2);
        const result = runProductionLint(input, 'scripts/example.ts', true);
        expect(result.text.split('\n').length).toBeGreaterThan(100);
        expect(result.status, result.output).toBe(1);
        expect(result.output).toContain('max-lines-per-function');
    }, 180_000);

    it('rejects hook violations exposed when formatting moves them beyond a next-line suppression', () => {
        const input =
            "import { useState } from 'react';\n\n" +
            '// eslint-disable-next-line react-hooks-js/rules-of-hooks, @eslint-react/rules-of-hooks -- Controlled suppression scope probe.\n' +
            'export function useExample(ready: boolean) { if (ready) { useState(0); } }\n';
        const filename = 'src/modules/Example/presentations/hooks/useExample.tsx';
        const fixed = runProductionLint(input, filename, true);
        expect(fixed.text).toContain('    if (ready) {\n        useState(0);\n    }');
        const checked = runProductionLint(fixed.text, filename);
        for (const result of [fixed, checked]) {
            expect(result.status, result.output).toBe(1);
            expect(result.output).toMatch(/@eslint-react(?:\/|\()rules-of-hooks/);
            expect(result.output).toMatch(/react-hooks-js(?:\/|\()rules-of-hooks/);
        }
    }, 180_000);

    it('fixes comment violations exposed when formatting moves them beyond a next-line suppression', () => {
        const input =
            '// eslint-disable-next-line @stylistic/spaced-comment -- Controlled suppression scope probe.\n' +
            'export function example() { /*comment*/ return 1; }\n';
        const filename = 'src/modules/Example/presentations/hooks/useExample.tsx';
        const fixed = runProductionLint(input, filename, true);
        expect(fixed.status, fixed.output).toBe(0);
        expect(fixed.text).toBe(
            '// eslint-disable-next-line @stylistic/spaced-comment -- Controlled suppression scope probe.\n' +
                'export function example() {\n    /* comment */ return 1;\n}\n'
        );
        const checked = runProductionLint(fixed.text, filename);
        expect(checked.status, checked.output).toBe(0);
    }, 180_000);

    it('keeps migrated comment fixes and suppression valid after final formatting', () => {
        const input = '//comment\n// eslint-disable-next-line sourdaw/no-enum\nexport enum Fruit{Apple}\n';
        const fixed = runProductionLint(input, 'scripts/example.ts', true);
        expect(fixed.status, fixed.output).toBe(0);
        expect(fixed.text).toBe(
            '// comment\n// eslint-disable-next-line sourdaw/no-enum\nexport enum Fruit {\n    Apple,\n}\n'
        );
        const verified = runProductionLint(fixed.text, 'scripts/example.ts');
        expect(verified.status, verified.output).toBe(0);
    }, 180_000);

    it('runs supported rules only in Oxlint checks and retains the demonstrated ESLint gaps', async () => {
        const eslint = new ESLint();
        const config = await eslint.calculateConfigForFile(resolve('src/app/App.tsx'));
        if (!config?.rules) {
            throw new Error('ESLint did not load the app configuration and rules');
        }
        const active = Object.entries(config.rules)
            .filter(([, setting]) => {
                if (!Array.isArray(setting) || typeof setting[0] !== 'number') {
                    throw new TypeError('ESLint resolved a rule without a normalized severity');
                }
                return setting[0] !== 0;
            })
            .map(([name]) => name);
        expect(active.sort()).toEqual(
            [
                '@eslint-react/exhaustive-deps',
                '@eslint-react/naming-convention-context-name',
                '@eslint-react/naming-convention-ref-name',
                '@eslint-react/no-array-index-key',
                '@eslint-react/set-state-in-effect',
                '@eslint-react/use-state',
                'react-hooks/exhaustive-deps',
                'react-hooks/refs',
                'react-hooks/set-state-in-effect',
                '@eslint-react/no-leaked-conditional-rendering',
                '@eslint-community/eslint-comments/disable-enable-pair',
                '@eslint-community/eslint-comments/no-aggregating-enable',
                '@eslint-community/eslint-comments/no-duplicate-disable',
                '@eslint-community/eslint-comments/no-unlimited-disable',
                '@eslint-community/eslint-comments/no-unused-enable',
                '@tanstack/query/no-rest-destructuring',
                '@tanstack/query/no-void-query-fn',
                '@typescript-eslint/naming-convention',
                'consistent-return',
                'id-length',
                'no-invalid-this',
                'no-restricted-syntax',
                'no-void',
                'prettier/prettier',
            ].sort()
        );
        const plugins = readFileSync('.oxlint-plugins.json', 'utf8');
        expect(plugins).not.toContain('no-leaked-conditional-rendering');
        expect(plugins).not.toContain('no-void-query-fn');
        expect(plugins).not.toContain('no-rest-destructuring');
    });

    it('reuses canonical moved settings in cofix mode without changing retained or parser scopes', () => {
        const targets: Array<'app' | 'spec' | 'script' | 'tool' | 'server' | 'e2e' | 'declaration'> = [
            'app',
            'spec',
            'script',
            'tool',
            'server',
            'e2e',
            'declaration',
        ];
        const query = `
            import { ESLint } from 'eslint';
            const eslint = new ESLint();
            const targets = {
                app: 'src/app/App.tsx',
                spec: 'src/app/__tests__/App.spec.tsx',
                script: 'scripts/runLint.ts',
                tool: 'scripts/example.mjs',
                server: 'server/example.ts',
                e2e: 'tests/e2e/example.ts',
                declaration: 'src/app/example.d.ts',
            };
            const result = {};
            for (const [name, filename] of Object.entries(targets)) {
                const config = await eslint.calculateConfigForFile(filename);
                if (!config) throw new Error('Missing config for ' + filename);
                result[name] = {
                    rules: config.rules,
                    project: config.languageOptions.parserOptions.project,
                    react: config.settings['react-x'],
                    resolver: config.settings['import-x/resolver'],
                    resolverNext: config.settings['import-x/resolver-next'],
                    imports: Object.keys(config.plugins).filter(name => name.startsWith('import-x')).sort(),
                    legacy: Object.keys(config.plugins).filter(name =>
                        ['jsx-a11y-x', 'promise', 'react-hooks'].includes(name)
                    ).sort(),
                };
            }
            console.log(JSON.stringify(result));
        `;
        const inspect = (fix: boolean) => {
            const result = spawnSync(process.execPath, ['--input-type=module', '-e', query], {
                cwd: process.cwd(),
                encoding: 'utf8',
                timeout: 60_000,
                env: eslintEnvironment(process.env, fix),
            });
            expect(result.status, result.stdout + result.stderr).toBe(0);
            const configs: unknown = JSON.parse(result.stdout);
            if (!isRecord(configs)) {
                throw new TypeError('ESLint did not return configuration snapshots');
            }
            if (
                Object.keys(configs).length !== targets.length ||
                targets.some((target) => !Object.hasOwn(configs, target))
            ) {
                throw new TypeError('ESLint did not return exactly the required configuration snapshot targets');
            }
            const snapshot = (target: string) => {
                const config = configs[target];
                if (!isRecord(config) || !isRecord(config.rules)) {
                    throw new TypeError(`ESLint returned an invalid configuration snapshot for ${target}`);
                }
                return {
                    rules: config.rules,
                    project: config.project,
                    react: config.react,
                    resolver: config.resolver,
                    resolverNext: config.resolverNext,
                    imports: config.imports,
                    legacy: config.legacy,
                };
            };
            return {
                app: snapshot('app'),
                spec: snapshot('spec'),
                script: snapshot('script'),
                tool: snapshot('tool'),
                server: snapshot('server'),
                e2e: snapshot('e2e'),
                declaration: snapshot('declaration'),
            };
        };
        const check = inspect(false);
        const fix = inspect(true);
        const canonical: unknown = JSON.parse(readFileSync('.oxlint-plugins.json', 'utf8'));
        if (!isRecord(canonical) || !isRecord(canonical.settings) || !Array.isArray(canonical.overrides)) {
            throw new TypeError('The canonical plugin configuration is incomplete');
        }
        const stylistic = canonical.overrides.find(
            (entry: unknown) =>
                isRecord(entry) && isRecord(entry.rules) && entry.rules['@stylistic/spaced-comment'] !== undefined
        );
        if (!isRecord(stylistic) || !isRecord(stylistic.rules)) {
            throw new TypeError('The canonical plugin configuration has no comment rule');
        }
        const commentSetting = stylistic.rules['@stylistic/spaced-comment'];
        if (!Array.isArray(commentSetting)) {
            throw new TypeError('The canonical comment rule has no options');
        }
        for (const target of targets) {
            for (const mode of [check, fix]) {
                expect(mode[target].legacy, target).toEqual(['jsx-a11y-x', 'promise', 'react-hooks']);
                expect(mode[target].imports, target).toEqual(['import-x', 'import-x-js']);
                expect(mode[target].resolverNext, target).toBeUndefined();
                expect(mode[target].rules['import-x/order'], target).toBeUndefined();
                for (const rule of [
                    '@eslint-react/exhaustive-deps',
                    '@eslint-react/naming-convention-context-name',
                    '@eslint-react/naming-convention-ref-name',
                    '@eslint-react/no-array-index-key',
                    '@eslint-react/set-state-in-effect',
                    '@eslint-react/use-state',
                    'react-hooks/exhaustive-deps',
                    'react-hooks/refs',
                    'react-hooks/set-state-in-effect',
                ]) {
                    const expected = rule === '@eslint-react/use-state' ? [2, {}] : [2];
                    expect(mode[target].rules[rule], `${target}: ${rule}`).toEqual(expected);
                }
                const legacyActive = Object.entries(mode[target].rules).filter(([name, setting]) => {
                    if (!/^(jsx-a11y-x|promise|react-hooks)\//.test(name)) {
                        return false;
                    }
                    if (!Array.isArray(setting)) {
                        throw new TypeError(`ESLint returned no normalized severity for ${name}`);
                    }
                    return setting[0] !== 0;
                });
                expect(legacyActive.map(([name]) => name).sort(), target).toEqual([
                    'react-hooks/exhaustive-deps',
                    'react-hooks/refs',
                    'react-hooks/set-state-in-effect',
                ]);
            }
            expect(fix[target].react, target).toEqual(canonical.settings['react-x']);
            expect(fix[target].resolver, target).toEqual(canonical.settings['import-x/resolver']);
            expect(check[target].resolver, target).toBeUndefined();
            const order = canonical.overrides.find(
                (entry: unknown) =>
                    isRecord(entry) && isRecord(entry.rules) && entry.rules['import-x-js/order'] !== undefined
            );
            if (!isRecord(order) || !isRecord(order.rules) || !Array.isArray(order.rules['import-x-js/order'])) {
                throw new Error('Missing canonical import order policy');
            }
            expect(check[target].rules['import-x-js/order'], target).toBeUndefined();
            // eslint-plugin-import-x 4.20 added forceFix with schema default false, which ESLint resolves into rule options.
            const orderOptionsWithDefaults = order.rules['import-x-js/order']
                .slice(1)
                .map((option: unknown) => (isRecord(option) ? { forceFix: false, ...option } : option));
            expect(fix[target].rules['import-x-js/order'], target).toEqual(
                target === 'tool' ? undefined : [2, ...orderOptionsWithDefaults]
            );
            expect(fix[target].project, target).toEqual(check[target].project);
            for (const rule of [
                '@eslint-react/no-leaked-conditional-rendering',
                '@tanstack/query/no-rest-destructuring',
                '@tanstack/query/no-void-query-fn',
                '@typescript-eslint/naming-convention',
                'prettier/prettier',
            ]) {
                expect(fix[target].rules[rule], `${target}: ${rule}`).toEqual(check[target].rules[rule]);
            }
            if (target === 'tool') {
                expect(fix[target].rules['@stylistic/spaced-comment'], target).toBeUndefined();
            } else {
                expect(fix[target].rules['@stylistic/spaced-comment'], target).toEqual([2, ...commentSetting.slice(1)]);
            }
            expect(check[target].rules['@stylistic/spaced-comment']).toBeUndefined();
        }
        for (const rule of [
            'preserve-caught-error',
            'no-useless-computed-key',
            'max-lines',
            'max-lines-per-function',
            'max-depth',
            'complexity',
        ]) {
            expect(check.app.rules[rule], rule).toBeUndefined();
            const setting = fix.app.rules[rule];
            if (!Array.isArray(setting)) {
                throw new TypeError(`Missing cofix setting for ${rule}`);
            }
            expect(setting[0], rule).toBe(2);
        }
        for (const target of ['spec', 'e2e']) {
            for (const rule of ['max-lines', 'max-lines-per-function', 'max-depth', 'complexity']) {
                const config = target === 'spec' ? fix.spec : fix.e2e;
                const setting = config.rules[rule];
                if (!Array.isArray(setting)) {
                    throw new TypeError(`Missing disabled cofix setting for ${target}: ${rule}`);
                }
                expect(setting[0], `${target}: ${rule}`).toBe(0);
            }
        }
        expect(fix.app.rules['sourdaw/no-type-assertion-escape']).toEqual([2]);
        expect(fix.spec.rules['sourdaw/no-type-assertion-escape']).toEqual([0]);
        expect(fix.tool.rules['sourdaw/no-enum']).toBeUndefined();
        expect(fix.tool.rules['@eslint-react/no-leaked-conditional-rendering']).toEqual([0]);
        const naming = fix.tool.rules['@typescript-eslint/naming-convention'];
        if (!Array.isArray(naming)) {
            throw new TypeError('ESLint returned no naming-convention setting for JavaScript tooling');
        }
        expect(naming[0]).toBe(0);
        expect(fix.app.rules['react-hooks-js/purity']).toEqual([2]);
        expect(fix.app.rules['react-hooks-js/refs']).toBeUndefined();
        expect(fix.app.rules['react-hooks/refs']).toEqual([2]);
        expect(fix.server.project).toEqual(['./server/tsconfig.json', './server/__tests__/tsconfig.json']);
        expect(fix.e2e.project).toBe('./tests/tsconfig.json');
        expect(fix.tool.project).toBe(false);
    }, 130_000);

    it.each([
        { target: 'eslint.config.mjs', eslintStarted: false, eslintPassed: false },
        { target: 'scripts/lint/sourdaw.mjs', eslintStarted: true, eslintPassed: true },
    ])(
        'routes focused $target to the ESLint pass only when its full pass covers it',
        ({ target, eslintStarted, eslintPassed }) => {
            const result = spawnSync(process.execPath, ['scripts/runLint.ts', target], {
                cwd: process.cwd(),
                encoding: 'utf8',
                env: { ...process.env, pnpm_config_verify_deps_before_run: 'false' },
                timeout: 120_000,
            });

            expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
            expect(result.stdout).toMatch(/lint: oxlint passed/);
            expect(result.stdout).toMatch(/lint: oxlint-plugins passed/);

            const observed = {
                eslintStarted: result.stdout.includes('lint: eslint started'),
                eslintPassed: /lint: eslint passed/.test(result.stdout),
            };
            expect(observed, result.stdout).toEqual({ eslintStarted, eslintPassed });
        },
        130_000
    );

    it('rejects default exports outside the required root config', () => {
        const directory = mkdtempSync(resolve('.eslint-config-regression-'));
        const ordinary = `${directory}.mjs`;
        const nestedConfig = join(directory, 'eslint.config.mjs');
        try {
            writeFileSync(ordinary, 'export default 1;\n');
            writeFileSync(nestedConfig, 'export default 1;\n');
            const result = spawnSync(
                resolve('node_modules/.bin/oxlint'),
                ['--quiet', '--threads=2', '--format=agent', ordinary, nestedConfig],
                { cwd: process.cwd(), encoding: 'utf8' }
            );
            expect(result.status, result.stderr).toBe(1);
            expect(result.stdout).toContain(
                `${relative(process.cwd(), ordinary)}:1:8: error import(no-default-export)`
            );
            expect(result.stdout).toContain(
                `${relative(process.cwd(), nestedConfig)}:1:8: error import(no-default-export)`
            );
        } finally {
            unlinkSync(ordinary);
            unlinkSync(nestedConfig);
            rmdirSync(directory);
        }
    });

    it.each([false, true])(
        'rejects missing, unmatched, unsupported and partially missing targets (fix=%s)',
        (fix) => {
            const root = createLintWorkspace();
            try {
                const directory = mkdtempSync(join(root, 'scripts/lint-targets-'));
                const valid = join(directory, 'valid.ts');
                const missing = join(directory, 'missing.ts');
                const unsupported = join(directory, 'example.rs');
                writeFileSync(valid, 'export const value = 1;\n');
                writeFileSync(unsupported, 'fn main() {}\n');
                for (const targets of [
                    [missing],
                    [join(directory, 'absent/**/*.ts')],
                    [unsupported],
                    [valid, missing],
                ]) {
                    const args = [resolve('scripts/runLint.ts')];
                    if (fix) {
                        args.push('--fix');
                    }
                    args.push(...targets);
                    const result = spawnSync(process.execPath, args, {
                        cwd: root,
                        encoding: 'utf8',
                        timeout: 120_000,
                        env: { ...process.env, pnpm_config_verify_deps_before_run: 'false' },
                    });
                    expect(result.status, result.stdout + result.stderr).toBe(1);
                }
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        },
        180_000
    );

    it('validates CommonJS parser admission in the Oxlint public-plugin pass', () => {
        const invalid = runProductionLint('export const value = 1;\n', 'scripts/example.cjs', true);
        expect(invalid.status, invalid.output).toBe(1);
        expect(invalid.output).not.toContain('lint: eslint started');
        expect(invalid.output).toContain('lint: oxlint-plugins failed');
        const valid = runProductionLint('module.exports = { value: 1 };\n', 'scripts/example.cjs', true);
        expect(valid.status, valid.output).toBe(0);
        expect(valid.output).not.toContain('lint: eslint started');
        expect(valid.output).toContain('lint: oxlint-plugins passed');
        expect(valid.text).toBe('module.exports = { value: 1 };\n');
    }, 180_000);

    it('enforces renamed store writes and repository re-exports through production wiring', () => {
        const filename = 'src/modules/Example/useCases/example.ts';
        const fixtures = [
            {
                rule: 'sourdaw/no-foreign-store-write',
                invalid:
                    "import { transportStore as foreign } from '#/modules/Transport/stores';\nconst alias = foreign;\nalias.update((value) => value);\n",
                valid: "import { transportStore as foreign } from '#/modules/Transport/stores';\nconst alias = foreign;\nalias.getSnapshot();\n",
            },
            {
                rule: 'sourdaw/no-usecase-repository-reexport',
                invalid: "export { read as load } from '../repositories/read';\n",
                valid: "import { read } from '../repositories/read';\n\nexport function load() {\n    return read();\n}\n",
            },
        ];
        for (const fixture of fixtures) {
            const rejected = lintMigratedRules(fixture.invalid, filename);
            expect(rejected.status, rejected.output).toBe(1);
            expect(
                rejected.messages
                    .filter((message) => message.ruleId === fixture.rule)
                    .map((message) => message.severity)
            ).toEqual(['error']);
            const accepted = lintMigratedRules(fixture.valid, filename);
            expect(accepted.status, accepted.output).toBe(0);
            expect(accepted.messages.filter((message) => message.ruleId === fixture.rule)).toEqual([]);
        }
    }, 60_000);

    it('applies the production Oxlint custom rules to invalid and valid TypeScript', () => {
        expect(lintMigratedRules('enum Fruit { Apple }\n').messages.map((message) => message.ruleId)).toContain(
            'sourdaw/no-enum'
        );
        expect(
            lintMigratedRules('const fruit = { Apple: 1 } as const;\n').messages.map((message) => message.ruleId)
        ).not.toContain('sourdaw/no-enum');
    }, 60_000);

    it('rejects a migrated violation in the production runner and accepts its valid replacement', () => {
        const root = createLintWorkspace();
        try {
            const directory = mkdtempSync(join(root, 'scripts/lint-route-'));
            const fixture = join(directory, 'example.ts');
            const run = () =>
                spawnSync(process.execPath, [resolve('scripts/runLint.ts'), fixture], {
                    cwd: root,
                    encoding: 'utf8',
                    timeout: 120_000,
                    env: { ...process.env, pnpm_config_verify_deps_before_run: 'false' },
                });
            writeFileSync(fixture, 'export enum Fruit {\n    Apple,\n}\n');
            const rejected = run();
            expect(rejected.status, rejected.stdout + rejected.stderr).toBe(1);
            expect(rejected.stdout).toContain('lint: oxlint passed');
            expect(rejected.stdout).toContain('error sourdaw(no-enum)');
            expect(rejected.stdout).toContain('lint: oxlint-plugins failed');
            expect(rejected.stdout).not.toContain('lint: eslint started');
            writeFileSync(fixture, 'export const fruit = { Apple: 1 } as const;\n');
            const accepted = run();
            expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
            expect(accepted.stdout).toContain('lint: oxlint-plugins passed');
            expect(accepted.stdout).toContain('lint: eslint passed');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }, 180_000);

    it('reports every assertion escape and no ordinary assertion', async () => {
        const rules = await configuredSourdawRules();
        const messages = rules['no-type-assertion-escape']?.meta?.messages;
        if (!messages) {
            throw new Error('The assertion-escape rule did not declare its diagnostic messages');
        }
        const lint = (code: string, _ruleEntry: unknown) =>
            lintMigratedRules(code, 'src/modules/Example/useCases/example.ts')
                .messages.filter((message) => message.ruleId === 'sourdaw/no-type-assertion-escape')
                .map((message) => Object.entries(messages).find(([, text]) => text === message.message)?.[0]);
        const migration = JSON.parse(readFileSync('.oxlint-plugins.json', 'utf8'));
        const production = migration.overrides.find(
            (entry: { files: string[] }) => entry.files[0] === '**/*.{ts,tsx,mts,cts}'
        ).rules['sourdaw/no-type-assertion-escape'];
        const assertionScopes = migration.overrides
            .filter(
                (entry: { rules?: Record<string, unknown> }) =>
                    entry.rules?.['sourdaw/no-type-assertion-escape'] !== undefined
            )
            .map((entry: { files: string[]; rules: Record<string, unknown> }) => [
                entry.files,
                entry.rules['sourdaw/no-type-assertion-escape'],
            ]);
        expect(assertionScopes).toEqual([
            [['**/*.{ts,tsx,mts,cts}'], 'error'],
            [
                [
                    '**/*.spec.{ts,tsx}',
                    '**/*.test.{ts,tsx}',
                    '**/setupTests.ts',
                    '**/*.mock.ts',
                    '**/__tests__/**/*.{ts,tsx}',
                    'src/**/testing/**/*.{ts,tsx}',
                ],
                'off',
            ],
        ]);

        expect(production).toBe('error');
        expect(lint('const value = input as never;', production)).toEqual(['noAsNever']);
        expect(lint('const value = input as any;', production)).toEqual(['noAsAny']);
        expect(lint('const value = input as unknown as Thing;', production)).toEqual(['noAsUnknownAs']);
        expect(lint('const value = [1, 2] as const;', production)).toEqual([]);
        expect(lint('const value = input as Thing;', production)).toEqual([]);
        expect(lint('const value = input as unknown;', production)).toEqual([]);

        expect(lint('const value = <never>input;', production)).toEqual(['noAsNever']);
        expect(lint('const value = <any>input;', production)).toEqual(['noAsAny']);
        expect(lint('const value = <Thing>(<unknown>input);', production)).toEqual(['noAsUnknownAs']);
        expect(lint('const value = <Thing>(input as unknown);', production)).toEqual(['noAsUnknownAs']);
        expect(lint('const value = (<unknown>input) as Thing;', production)).toEqual(['noAsUnknownAs']);
        expect(lint('const value = <Thing>input;', production)).toEqual([]);
        expect(lint('const value = <unknown>input;', production)).toEqual([]);

        expect(lint('const value = (input as unknown)! as Thing;', production)).toEqual(['noAsUnknownAs']);
        expect(lint('const value = (input as unknown satisfies unknown) as Thing;', production)).toEqual([
            'noAsUnknownAs',
        ]);
        expect(lint('const value = <Thing>(<unknown>input)!;', production)).toEqual(['noAsUnknownAs']);
        expect(lint('const value = <Thing>(<unknown>input satisfies unknown);', production)).toEqual(['noAsUnknownAs']);
        expect(lint('const value = input!;', production)).toEqual([]);
        expect(lint('const value = (input as Thing)!;', production)).toEqual([]);
        expect(lint('const value = (input as Thing)! as Other;', production)).toEqual([]);

        const restoreHandler = lintMigratedRules(
            'const value = input as never;',
            'src/modules/Example/handlers/restore/handleRestoreTrack.ts'
        );
        expect(
            restoreHandler.messages
                .filter((message) => message.ruleId === 'sourdaw/no-type-assertion-escape')
                .map((message) => message.message)
        ).toEqual([messages.noAsNever]);
    }, 180_000);

    it('admits private type companions and retains the function export limit', () => {
        for (const folder of ['useCases', 'repositories']) {
            const filename = `src/modules/Example/${folder}/companion.ts`;
            const diagnostics = (source: string) =>
                lintMigratedRules(source, filename).messages.filter(
                    (message) => message.ruleId === 'sourdaw/no-multiple-function-exports'
                );
            expect(diagnostics('export type Shape = { id: string };')).toEqual([]);
            expect(diagnostics('export function run() {}')).toEqual([]);
            expect(
                diagnostics('export function run() {} export function other() {}').map((message) => message.severity)
            ).toEqual(['error']);
        }
    }, 180_000);

    it('preserves custom rule diagnostics through the loaded plugin', async () => {
        const rules = await configuredSourdawRules();
        const cases = [
            {
                rule: 'no-useeffect-fetching',
                messageId: 'noUseEffectFetching',
                filename: 'src/modules/Example/presentations/hooks/useExample.tsx',
                invalid: 'useEffect(() => { if (ready) { fetch(url); } }, []);',
                valid: 'useEffect(() => { if (ready) { updateView(); } }, []);',
            },
            {
                rule: 'no-useeffect-derived-state',
                messageId: 'noDerivedStateEffect',
                filename: 'src/modules/Example/presentations/hooks/useExample.tsx',
                invalid: 'React.useLayoutEffect(() => { if (ready) { setValue(value); } }, [value]);',
                valid: 'React.useLayoutEffect(() => { if (ready) { setValue(fetch(url)); } }, [value]);',
            },
            {
                rule: 'no-useeffect-derived-state',
                messageId: 'noDerivedStateEffect',
                filename: 'src/modules/Example/presentations/hooks/useExample.tsx',
                invalid: 'useEffect(() => { setActiveDevice(id); }, [id]);',
                valid: 'useEffect(() => { setActiveDevice(id); return () => setActiveDevice(null); }, [id]);',
            },
            {
                rule: 'no-multiple-function-exports',
                messageId: 'noMultipleFunctionExports',
                filename: 'src/modules/Example/useCases/example.ts',
                invalid:
                    "import { inject as wire } from '#/infra/di/inject'; export const first = wire(deps)(() => 1); export const second = () => 2;",
                valid: "import { inject as wire } from '#/infra/di/inject'; export const first = wire(deps)(() => 1); export const second = 2;",
            },
            {
                rule: 'no-type-only-private-module-import',
                messageId: 'noTypeOnlyPrivateModuleImport',
                filename: 'src/modules/Example/useCases/example.ts',
                invalid: "import type { Thing } from '#/modules/Other/models/Thing';",
                valid: "import type { Thing } from '#/modules/Example/models/Thing';",
            },
            {
                rule: 'no-type-assertion-escape',
                messageId: 'noAsUnknownAs',
                filename: 'src/modules/Example/useCases/example.ts',
                invalid: 'const value = input as unknown as string;',
                valid: 'const value = input as unknown;',
            },
            {
                rule: 'no-type-assertion-escape',
                messageId: 'noAsAny',
                filename: 'src/modules/Example/useCases/example.ts',
                invalid: 'const value = input as any;',
                valid: 'const value = input as string;',
            },
        ];

        for (const fixture of cases) {
            const lint = (code: string) =>
                lintMigratedRules(code, fixture.filename).messages.filter(
                    (message) => message.ruleId === `sourdaw/${fixture.rule}`
                );
            const messages = rules[fixture.rule]?.meta?.messages;
            if (!messages) {
                throw new Error(`The ${fixture.rule} rule did not declare its diagnostic messages`);
            }
            const interpolated = new Map([
                [
                    'noMultipleFunctionExports',
                    'Use-case and repository files must export at most one function value. Found 2 exported functions: first, second.',
                ],
                [
                    'noTypeOnlyPrivateModuleImport',
                    'Do not import types from another module private folder (`models`). Use an events contract, public value contract derivation, or a local consumer-owned type.',
                ],
            ]);
            const expected = interpolated.get(fixture.messageId) ?? messages[fixture.messageId];
            if (expected === undefined) {
                throw new Error(`The ${fixture.rule} rule did not declare ${fixture.messageId}`);
            }
            expect(
                lint(fixture.invalid).map((message) => message.message),
                fixture.rule
            ).toEqual([expected]);
            expect(lint(fixture.valid), fixture.rule).toEqual([]);
        }

        expect(
            lintMigratedRules('task.then(value => Promise.resolve(value));')
                .messages.filter((message) => message.ruleId === 'promise-js/no-return-wrap')
                .map((message) => message.message)
        ).toHaveLength(1);
        expect(
            lintMigratedRules('task.then(value => value);').messages.filter(
                (message) => message.ruleId === 'promise-js/no-return-wrap'
            )
        ).toEqual([]);
    }, 180_000);

    it('fails the lint gate on a new violation of a promoted preset rule', async () => {
        const result = lintMigratedRules('export const Comment = () => <div>// note</div>;\n', 'src/app/Comment.tsx');
        expect(
            result.messages
                .filter((message) => message.ruleId === '@eslint-react/jsx-no-comment-textnodes')
                .map((message) => message.severity)
        ).toEqual(['error']);
        expect(result.status).toBe(1);
    }, 60_000);

    it('fails the lint gate on a new violation of a promoted promise rule', () => {
        const directory = mkdtempSync(resolve('.oxlint-warn-levels-'));
        const fixture = join(directory, 'promise.mjs');
        try {
            writeFileSync(fixture, 'export const value = Promise.resolve(1, 2);\n');
            const result = spawnSync(
                resolve('node_modules/.bin/oxlint'),
                ['--quiet', '--threads=2', '--format=agent', fixture],
                { cwd: process.cwd(), encoding: 'utf8' }
            );
            expect(result.status, result.stdout + result.stderr).toBe(1);
            expect(result.stdout).toContain(`${relative(process.cwd(), fixture)}:1:22: error promise(valid-params)`);
        } finally {
            unlinkSync(fixture);
            rmdirSync(directory);
        }
    });

    // Load retained TypeScript programs after subprocess probes so their compiler heaps do not overlap.

    it('still rejects all four typed service gaps through the retained ESLint route', async () => {
        const root = createLintWorkspace();
        const code = `import { useQuery, type UseQueryResult } from '@tanstack/react-query';
declare function useWrapped(): UseQueryResult<number>;
export function useExample() {
    const { data, ...rest } = useWrapped();
    const query = useQuery({ queryKey: ['item'], queryFn: () => { console.log('missing return'); } });
    return { data, rest, query };
}
export function Example<T>({ count }: { count: number }) {
    return <div>{count && <span />}</div>;
}
`;
        try {
            mkdirSync(join(root, 'src/app'), { recursive: true });
            const directory = mkdtempSync(join(root, 'src/app/retained-lint-'));
            const fixture = join(directory, 'Example.tsx');
            writeFileSync(fixture, code);
            clearCaches();
            const [result] = await new ESLint({ cwd: root }).lintText(code, { filePath: fixture });
            expect(result?.fatalErrorCount, JSON.stringify(result?.messages)).toBe(0);
            expect(result?.messages.map((message) => message.ruleId)).toEqual(
                expect.arrayContaining([
                    '@eslint-react/no-leaked-conditional-rendering',
                    '@tanstack/query/no-void-query-fn',
                    '@tanstack/query/no-rest-destructuring',
                    '@typescript-eslint/naming-convention',
                ])
            );
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }, 60_000);

    it('retains comment hygiene whose blanket-directive diagnostics need negative columns', async () => {
        const root = createLintWorkspace();
        const invalid = `/* eslint-disable sourdaw/no-enum */
/* eslint-disable sourdaw/no-enum */
/* eslint-disable sourdaw/no-type-assertion-escape */
/* eslint-enable */
/* eslint-enable sourdaw/no-enum */
/* eslint-disable */
/* eslint-disable */
export const value = 1;
`;
        const valid = `/* eslint-disable sourdaw/no-enum */
export const value = 1;
/* eslint-enable sourdaw/no-enum */
`;
        try {
            mkdirSync(join(root, 'src/app'), { recursive: true });
            const directory = mkdtempSync(join(root, 'src/app/retained-comments-'));
            const fixture = join(directory, 'example.ts');
            writeFileSync(fixture, invalid);
            // CI uses single-run programs, whose initial file list predates this fixture.
            clearCaches();
            const eslint = new ESLint({ cwd: root });
            const [rejected] = await eslint.lintText(invalid, { filePath: fixture });
            expect(rejected?.fatalErrorCount, JSON.stringify(rejected?.messages)).toBe(0);
            expect(rejected?.messages.map((message) => message.ruleId)).toEqual(
                expect.arrayContaining([
                    '@eslint-community/eslint-comments/disable-enable-pair',
                    '@eslint-community/eslint-comments/no-aggregating-enable',
                    '@eslint-community/eslint-comments/no-duplicate-disable',
                    '@eslint-community/eslint-comments/no-unlimited-disable',
                    '@eslint-community/eslint-comments/no-unused-enable',
                ])
            );
            const [accepted] = await eslint.lintText(valid, { filePath: fixture });
            expect(accepted?.fatalErrorCount, JSON.stringify(accepted?.messages)).toBe(0);
            expect(
                accepted?.messages.filter((message) => message.ruleId?.startsWith('@eslint-community/eslint-comments/'))
            ).toEqual([]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }, 60_000);
});
