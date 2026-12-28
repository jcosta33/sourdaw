import '@typescript-eslint/parser'; // Warm the lazy parser planPrLint's body proof requires: cold ~1.4s vs ~0.08s pre-warmed on shared hosts.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { planPrLint } from '../prLintPlan.ts';
import { readCheckoutDiff } from '../prValidationScopeCheckout.ts';

const PRODUCT = 'src/helpers/score.ts';
const UNIT_SPEC = 'src/helpers/__tests__/score.spec.ts';
const BEFORE = 'export function score(value: number): number { return value + 1; }\n';
const AFTER = BEFORE.replace('+ 1', '+ 2');
// Hosted CI ran all 31 tests in 5581 ms; shared-host Git fixtures plus parser load are the wall-clock risk.
const GIT_PLANNER_CASE_TIMEOUT_MS = 30_000;
const roots: string[] = [];

afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

function integrationFixture(before: Record<string, string | Buffer>, after: Record<string, string | Buffer>) {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-pr-lint-'));
    roots.push(root);

    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const write = (path: string, text: string | Buffer, mode?: number) => {
        const file = join(root, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text, { mode });
    };
    const commit = (message: string) => {
        git('add', '-A');
        git('commit', '-qm', message);
        return git('rev-parse', 'HEAD');
    };

    git('init', '-qb', 'main');
    git('config', 'user.name', 'PR lint scope fixture');
    git('config', 'user.email', 'ci@example.invalid');
    git('config', 'commit.gpgSign', 'false');
    for (const [path, text] of Object.entries(before)) {
        write(path, text);
    }
    const base = commit('base');
    git('checkout', '-qb', 'candidate');
    for (const [path, text] of Object.entries(after)) {
        write(path, text);
    }
    const head = commit('candidate');
    git('checkout', '-q', 'main');
    write('src/app/concurrent.ts', 'export const concurrent = true;\n');
    const firstParent = commit('concurrent main edit');
    git('merge', '-q', '--no-ff', '-m', 'PR integration', head);
    const checkout = git('rev-parse', 'HEAD');
    const integration = () => readCheckoutDiff(root, base, head);
    const plan = () => planPrLint(root, head, integration());

    return { root, checkout, firstParent, head, git, write, integration, plan };
}

describe('PR product lint scope', { timeout: GIT_PLANNER_CASE_TIMEOUT_MS }, () => {
    it('uses only the sorted independent body edits relative to the integration first parent', () => {
        const testBefore = "import { expect, it } from 'vitest';\nit('score', () => { expect(1).toBe(1); });\n";
        const testAfter = testBefore.replace('expect(1).toBe(1)', 'expect(2).toBe(2)');
        const fixture = integrationFixture(
            { [PRODUCT]: BEFORE, [UNIT_SPEC]: testBefore },
            { [PRODUCT]: AFTER, [UNIT_SPEC]: testAfter }
        );
        fixture.write('diff-order', `${PRODUCT}\n${UNIT_SPEC}\n`);
        fixture.git('config', 'diff.orderFile', 'diff-order');

        expect(fixture.integration()).toEqual({
            checkout: fixture.checkout,
            firstParent: fixture.firstParent,
            diff: `M\0${PRODUCT}\0M\0${UNIT_SPEC}\0`,
            diffSummary: [],
        });
        expect(fixture.plan()).toEqual({ mode: 'files', checkout: fixture.checkout, files: [UNIT_SPEC, PRODUCT] });

        fixture.git('checkout', '-q', '--detach', fixture.head);
        expect(fixture.plan()).toEqual({ mode: 'full' });
    });

    it.each([
        [
            'an inferred return',
            'export function score() { return 1; }\n',
            'export function score() { return Promise.resolve(1); }\n',
        ],
        [
            'a return annotation that looks up a body-local value',
            'export function score(): typeof result { const result = 1; return result; }\n',
            'export function score(): typeof result { const result = Promise.resolve(1); return result; }\n',
        ],
    ])('keeps full lint when %s can cause a floating promise in an untouched caller', (_label, before, after) => {
        const consumer = "import { score } from './score';\n\nscore();\n";
        const fixture = integrationFixture(
            { [PRODUCT]: before, 'src/helpers/consumer.ts': consumer },
            { [PRODUCT]: after }
        );

        expect(fixture.integration().diff).toBe(`M\0${PRODUCT}\0`);
        expect(fixture.plan()).toEqual({ mode: 'full' });
    });

    it.each([
        ['header directive', BEFORE, `// @ts-nocheck\n${AFTER}`],
        ['import change', BEFORE, `import { other } from './other';\n${AFTER}`],
        ['export change', BEFORE, AFTER.replace('export ', 'export default ')],
        ['signature change', BEFORE, AFTER.replace('value: number', 'value: 1 | 2')],
        [
            'computed property in a return annotation',
            "export function score(): { [key]: number } { const key = 'before'; return { [key]: 1 }; }\n",
            "export function score(): { [key]: number } { const key = 'after'; return { [key]: 1 }; }\n",
        ],
        [
            'type query in a generic constraint',
            'export function score<Input extends typeof limit>(value: Input): Input { const limit = 1; return value; }\n',
            'export function score<Input extends typeof limit>(value: Input): Input { const limit = 2; return value; }\n',
        ],
        [
            'type query in a parameter annotation',
            'const limit = 5; export function score(value: typeof limit): number { return value + 1; }\n',
            'const limit = 5; export function score(value: typeof limit): number { return value + 2; }\n',
        ],
        ['ambient declaration', BEFORE, `declare global { interface Window { score: number } }\n${AFTER}`],
        ['script without a module', BEFORE.replace('export ', ''), AFTER.replace('export ', '')],
        [
            'parameter with a default',
            BEFORE.replace('value: number', 'value: number = 0'),
            AFTER.replace('value: number', 'value: number = 0'),
        ],
        [
            'class method',
            `export class Scorer { ${BEFORE.replace('export function ', '').trim()} }\n`,
            `export class Scorer { ${AFTER.replace('export function ', '').trim()} }\n`,
        ],
        ['dynamic module reference', BEFORE, AFTER.replace('return', "void import('./extra'); return")],
        ['escaped module reference', BEFORE, AFTER.replace('return', "r\\u0065quire('./extra'); return")],
        ['CommonJS export', BEFORE, AFTER.replace('return', 'module.exports.score = score; return')],
        ['invalid TypeScript', BEFORE, AFTER.replace('return', 'const = 1; return')],
        ['invalid cross-file scanner syntax in the first parent', BEFORE.replace('return', 'other<>(); return'), AFTER],
    ])('keeps full lint for %s', (_label, before, after) => {
        expect(integrationFixture({ [PRODUCT]: before }, { [PRODUCT]: after }).plan()).toEqual({ mode: 'full' });
    });

    it('keeps full lint when decoding changes the bytes outside an otherwise isolated body', () => {
        const source = (invalidByte: number, text: string) =>
            Buffer.concat([Buffer.from('// non-UTF-8 '), Buffer.from([invalidByte]), Buffer.from(`\n${text}`)]);
        const fixture = integrationFixture({ [PRODUCT]: source(0x80, BEFORE) }, { [PRODUCT]: source(0x81, AFTER) });

        expect(fixture.plan()).toEqual({ mode: 'full' });
    });

    it.each([
        'src/helpers/generated/score.ts',
        'src/helpers/__tests__/fixture.ts',
        'src/helpers/testing/fixture.ts',
        'src/helpers/vendor/score.ts',
        'src/helpers/node_modules/score.ts',
        'src/helpers/score.mock.ts',
        'src/helpers/score.d.ts',
        'src/helpers/score.tsx',
        'src/routeTree.gen.ts',
    ])('keeps full lint for a body edit in %s', (path) => {
        expect(integrationFixture({ [path]: BEFORE }, { [path]: AFTER }).plan()).toEqual({ mode: 'full' });
    });

    it('keeps full lint for an added product source or a change beyond the file cap', () => {
        const added = integrationFixture({ [PRODUCT]: BEFORE }, { 'src/helpers/newScore.ts': AFTER });
        expect(added.plan()).toEqual({ mode: 'full' });

        const paths = Array.from({ length: 21 }, (_element, index) => `src/helpers/score-${index}.ts`);
        const before = Object.fromEntries(paths.map((path) => [path, BEFORE]));
        const after = Object.fromEntries(paths.map((path) => [path, AFTER]));
        expect(integrationFixture(before, after).plan()).toEqual({ mode: 'full' });
    });

    it('runs the file targets on the bound checkout and propagates pnpm status', () => {
        const excluded = 'src/helpers/vendor/score.ts';
        const withNamedType = (source: string) => `type Result = number;\n${source.replace('): number', '): Result')}`;
        const fixture = integrationFixture(
            { [PRODUCT]: withNamedType(BEFORE), [excluded]: BEFORE },
            { [PRODUCT]: withNamedType(AFTER) }
        );
        fixture.write('bin/pnpm', '#!/bin/sh\nprintf "%s\\n" "$@"\nexit 7\n', 0o755);
        const run = (plan: unknown, checkout: string) =>
            spawnSync(process.execPath, [resolve('scripts/prLintScope.ts')], {
                cwd: fixture.root,
                encoding: 'utf8',
                env: {
                    ...process.env,
                    GITHUB_SHA: checkout,
                    PATH: `${join(fixture.root, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
                    PR_LINT_PLAN: JSON.stringify(plan),
                },
            });

        const plan = fixture.plan();
        expect(plan).toEqual({ mode: 'files', checkout: fixture.checkout, files: [PRODUCT] });
        const focused = run(plan, fixture.checkout);
        expect(focused.status, focused.stderr).toBe(7);
        expect(focused.stdout).toBe(`lint\n--\n${PRODUCT}\n`);

        const unsafe = run({ ...plan, files: [excluded] }, fixture.checkout);
        expect(unsafe.status, unsafe.stderr).toBe(7);
        expect(unsafe.stdout).toBe('lint:full\n');

        const stale = run({ ...plan, checkout: fixture.head }, fixture.head);
        expect(stale.status, stale.stderr).toBe(7);
        expect(stale.stdout).toBe('lint:full\n');
    });
});
