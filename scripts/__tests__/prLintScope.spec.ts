import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { planPrLint } from '../prLintPlan.ts';
import { LINT_FULL_REASON } from '../prLintScope.ts';
import { readCheckoutDiff } from '../prValidationScopeCheckout.ts';
import { PR_LINT_SCOPE_ENV } from '../runLint.ts';

const PRODUCT = 'src/helpers/score.ts';
const OTHER = 'src/helpers/other.ts';
const UNIT_SPEC = 'src/helpers/__tests__/score.spec.ts';
const README = 'README.md';
const RUST = 'crates/daw-engine/src/lib.rs';
const PACKAGE = 'package.json';
const ROUTE_TREE = 'src/routeTree.gen.ts';
const DOT_TARGET = 'src/helpers/.eslint-only.ts';
const DOT_EXTENSION_TARGET = 'src/.ts';
const WASM = 'src/modules/AudioEngine/wasm/probe.js';
const WASM_KEEP = 'src/modules/AudioEngine/wasm/keep.js';
const WASM_IGNORE = 'src/modules/AudioEngine/wasm/*.js';
const SCRIPT_MJS = 'scripts/tools/tool.mjs';
const KEPT_BY_RC = 'src/helpers/kept-by-rc.mts';
const KEPT_BY_PLUGINS = 'src/helpers/kept-by-plugins.mts';
const KEPT_BY_QUALITY = 'src/helpers/kept-by-quality.mts';
const BEFORE = 'export function score(value: number): number { return value + 1; }\n';
const AFTER = BEFORE.replace('+ 1', '+ 2');
const SPEC_BEFORE = "import { expect, it } from 'vitest';\nit('score', () => { expect(1).toBe(1); });\n";
const SPEC_AFTER = SPEC_BEFORE.replace('expect(1).toBe(1)', 'expect(2).toBe(2)');
const GIT_PLANNER_CASE_TIMEOUT_MS = 30_000;
const DEFAULT_CONFIGS = {
    '.oxlintrc.json': `${JSON.stringify(
        {
            ignorePatterns: [
                ROUTE_TREE,
                DOT_TARGET,
                DOT_EXTENSION_TARGET,
                WASM_IGNORE,
                'scripts/**/*.mjs',
                KEPT_BY_PLUGINS,
                KEPT_BY_QUALITY,
            ],
        },
        null,
        4
    )}\n`,
    '.oxlint-plugins.json': `${JSON.stringify(
        {
            ignorePatterns: [ROUTE_TREE, DOT_TARGET, DOT_EXTENSION_TARGET, WASM_IGNORE, KEPT_BY_RC, KEPT_BY_QUALITY],
        },
        null,
        4
    )}\n`,
    '.oxlint-quality.json': `${JSON.stringify(
        {
            ignorePatterns: [
                ROUTE_TREE,
                DOT_TARGET,
                DOT_EXTENSION_TARGET,
                WASM_IGNORE,
                'scripts/**/*.mjs',
                KEPT_BY_RC,
                KEPT_BY_PLUGINS,
            ],
        },
        null,
        4
    )}\n`,
};

const roots: string[] = [];

afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

function sortByPath<T extends { path: string }>(records: readonly T[]): T[] {
    return [...records].sort((left, right) => {
        if (left.path < right.path) {
            return -1;
        }
        return left.path > right.path ? 1 : 0;
    });
}

function integrationFixture(
    before: Record<string, string | Buffer>,
    after: Record<string, string | Buffer>,
    { deleted = [] }: { deleted?: readonly string[] } = {}
) {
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
    for (const [path, text] of Object.entries({ ...DEFAULT_CONFIGS, ...before })) {
        write(path, text);
    }
    const base = commit('base');
    git('checkout', '-qb', 'candidate');
    for (const [path, text] of Object.entries(after)) {
        write(path, text);
    }
    for (const path of deleted) {
        rmSync(join(root, path));
    }
    const head = commit('candidate');
    git('checkout', '-q', 'main');
    write('src/app/concurrent.ts', 'export const concurrent = true;\n');
    const firstParent = commit('concurrent main edit');
    git('merge', '-q', '--no-ff', '-m', 'PR integration', head);
    const checkout = git('rev-parse', 'HEAD');
    const integration = () => readCheckoutDiff(root, base, head);
    const plan = () => planPrLint(root, head, integration());

    return { root, base, checkout, firstParent, head, git, write, integration, plan };
}

function pnpmRunner(fixture: ReturnType<typeof integrationFixture>) {
    const log = join(fixture.root, 'pnpm-invocation.log');
    const scopeLog = join(fixture.root, 'pnpm-scope.log');
    fixture.write(
        'bin/pnpm',
        [
            '#!/bin/sh',
            `printf '%s\\n' "$@" >> '${log}'`,
            `printf '%s' "\${${PR_LINT_SCOPE_ENV}-}" >> '${scopeLog}'`,
            `printf '%s\\n' "$@"`,
            'exit 7',
            '',
        ].join('\n'),
        0o755
    );
    return (plan: unknown, checkout: string) => {
        rmSync(log, { force: true });
        rmSync(scopeLog, { force: true });
        const result = spawnSync(process.execPath, [resolve('scripts/prLintScope.ts')], {
            cwd: fixture.root,
            encoding: 'utf8',
            env: {
                ...process.env,
                GITHUB_SHA: checkout,
                PATH: `${join(fixture.root, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
                PR_LINT_PLAN: JSON.stringify(plan),
                [PR_LINT_SCOPE_ENV]: '',
            },
        });
        const invoked = existsSync(log) ? readFileSync(log, 'utf8') : '';
        const scope = existsSync(scopeLog) ? readFileSync(scopeLog, 'utf8') : '';
        return { ...result, invoked, scope };
    };
}

function runLintRunner(targets: readonly string[], scope: boolean) {
    const directory = mkdtempSync(join(tmpdir(), 'sourdaw-lint-runner-'));
    roots.push(directory);
    const log = join(directory, 'pnpm-invocations.log');
    writeFileSync(join(directory, 'oxlint-quality-baseline.json'), '{}\n');
    mkdirSync(join(directory, 'server/node_modules'), { recursive: true });
    writeFileSync(
        join(directory, 'pnpm'),
        [
            '#!/bin/sh',
            `printf '%s\\n' "$*" >> '${log}'`,
            'case " $* " in',
            '  *" --format=json "*)',
            `    printf '%s\\n' '{"number_of_files":${targets.length},"diagnostics":[]}'`,
            '    exit 0',
            '    ;;',
            'esac',
            'exit 0',
            '',
        ].join('\n'),
        { mode: 0o755 }
    );
    const result = spawnSync(process.execPath, [resolve('scripts/runLint.ts'), ...targets], {
        cwd: directory,
        encoding: 'utf8',
        env: {
            ...process.env,
            PATH: `${directory}${delimiter}${process.env.PATH ?? ''}`,
            [PR_LINT_SCOPE_ENV]: scope ? '1' : '',
        },
    });
    let invocations: string[] = [];
    if (existsSync(log)) {
        invocations = readFileSync(log, 'utf8')
            .split('\n')
            .filter((line) => line !== '');
    }
    return { result, invocations };
}

describe('PR product lint scope', { timeout: GIT_PLANNER_CASE_TIMEOUT_MS }, () => {
    it('plans every changed and added source under the lint roots and declares skips only for non-targets', () => {
        const before = {
            [PRODUCT]: BEFORE,
            'src/components/Button.tsx': 'export const button = 1;\n',
            'scripts/tools/tool.ts': 'export const tool = 1;\n',
            [SCRIPT_MJS]: 'export const mjs = 1;\n',
            'electron/main.ts': 'export const main = 1;\n',
            'tests/e2e/flow.spec.ts': 'export const flow = 1;\n',
            'server/index.ts': 'export const server = 1;\n',
            [README]: '# before\n',
            [RUST]: 'fn before() {}\n',
            [PACKAGE]: '{"name":"before"}\n',
            [ROUTE_TREE]: 'export const routes = 1;\n',
        };
        const after = {
            [PRODUCT]: AFTER,
            'src/components/Button.tsx': 'export const button = 2;\n',
            'scripts/tools/tool.ts': 'export const tool = 2;\n',
            [SCRIPT_MJS]: 'export const mjs = 2;\n',
            'electron/main.ts': 'export const main = 2;\n',
            'tests/e2e/flow.spec.ts': 'export const flow = 2;\n',
            'server/index.ts': 'export const server = 2;\n',
            [README]: '# after\n',
            [RUST]: 'fn after() {}\n',
            [PACKAGE]: '{"name":"after"}\n',
            [ROUTE_TREE]: 'export const routes = 2;\n',
            'electron/added.ts': 'export const added = true;\n',
        };
        const fixture = integrationFixture(before, after);

        const expectedChanges = sortByPath([
            ...Object.keys(before).map((path) => ({ path, status: 'M' })),
            { path: 'electron/added.ts', status: 'A' },
        ]);
        const expectedFiles = [
            'electron/added.ts',
            'electron/main.ts',
            SCRIPT_MJS,
            'scripts/tools/tool.ts',
            'server/index.ts',
            'src/components/Button.tsx',
            PRODUCT,
            ROUTE_TREE,
            'tests/e2e/flow.spec.ts',
        ];
        const expectedSkips = sortByPath(
            [README, RUST, PACKAGE].map((path) => ({ path, reason: 'not-a-lint-target' as const }))
        );

        expect(fixture.plan()).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: expectedChanges,
            files: expectedFiles,
            skipped: expectedSkips,
        });
    });

    it.each([
        ['a header directive', BEFORE, `// @ts-nocheck\n${AFTER}`],
        ['an export change', BEFORE, AFTER.replace('export ', 'export default ')],
        ['a signature change', BEFORE, AFTER.replace('value: number', 'value: 1 | 2')],
        ['a dynamic import', BEFORE, AFTER.replace('return', "void import('./extra'); return")],
        ['invalid TypeScript', BEFORE, AFTER.replace('return', 'const = 1; return')],
        ['a removed import', `import { other } from './other';\n${BEFORE}`, BEFORE],
        ['an ambient declaration', BEFORE, `declare global { interface Window { score: number } }\n${AFTER}`],
        ['a CommonJS export', BEFORE, AFTER.replace('return', 'module.exports.score = score; return')],
        [
            'an inferred return change',
            'export function score() { return 1; }\n',
            'export function score() { return Promise.resolve(1); }\n',
        ],
    ])('lints a changed target after %s without requiring an isolated edit', (_label, before, after) => {
        const fixture = integrationFixture({ [PRODUCT]: before }, { [PRODUCT]: after });

        expect(fixture.plan()).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path: PRODUCT, status: 'M' }],
            files: [PRODUCT],
            skipped: [],
        });
    });

    it.each([
        ['an export outside the test callback', `${SPEC_AFTER}export const outside = 1;\n`],
        ['an invalid TypeScript edit', SPEC_AFTER.replace('expect(2)', 'const = 2; expect(2)')],
        ['a removed test import', SPEC_AFTER.replace("import { expect, it } from 'vitest';\n", '')],
    ])('lints a changed unit spec after %s without requiring an isolated edit', (_label, after) => {
        const fixture = integrationFixture({ [UNIT_SPEC]: SPEC_BEFORE }, { [UNIT_SPEC]: after });

        expect(fixture.plan()).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path: UNIT_SPEC, status: 'M' }],
            files: [UNIT_SPEC],
            skipped: [],
        });
    });

    it('still lints a changed target whose decoded bytes contain replacement characters', () => {
        const source = (invalidByte: number, text: string) =>
            Buffer.concat([Buffer.from('// non-UTF-8 '), Buffer.from([invalidByte]), Buffer.from(`\n${text}`)]);
        const fixture = integrationFixture({ [PRODUCT]: source(0x80, BEFORE) }, { [PRODUCT]: source(0x81, AFTER) });

        expect(fixture.plan()).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path: PRODUCT, status: 'M' }],
            files: [PRODUCT],
            skipped: [],
        });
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
    ])('lints the changed source file %s under the lint roots', (path) => {
        const fixture = integrationFixture({ [path]: BEFORE }, { [path]: AFTER });

        expect(fixture.plan()).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path, status: 'M' }],
            files: [path],
            skipped: [],
        });
    });

    it('lints an ESLint-scope target that all three Oxlint passes ignore', () => {
        const fixture = integrationFixture(
            { [ROUTE_TREE]: 'export const routes = 1;\n' },
            { [ROUTE_TREE]: 'export const routes = 2;\n' }
        );

        expect(fixture.plan()).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path: ROUTE_TREE, status: 'M' }],
            files: [ROUTE_TREE],
            skipped: [],
        });
    });

    it('lints an ESLint-scope dotfile target that all three Oxlint passes ignore', () => {
        const fixture = integrationFixture(
            { [DOT_TARGET]: 'export const dot = 1;\n' },
            { [DOT_TARGET]: 'export const dot = 2;\n' }
        );
        const plan = fixture.plan();

        expect(plan).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path: DOT_TARGET, status: 'M' }],
            files: [DOT_TARGET],
            skipped: [],
        });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe(`lint\n--\n${DOT_TARGET}\n`);
    });

    it('lints an ESLint-scope extension-only dotfile target that all three Oxlint passes ignore', () => {
        const fixture = integrationFixture(
            { [DOT_EXTENSION_TARGET]: 'export const dot = 1;\n' },
            { [DOT_EXTENSION_TARGET]: 'export const dot = 2;\n' }
        );
        const plan = fixture.plan();

        expect(plan).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path: DOT_EXTENSION_TARGET, status: 'M' }],
            files: [DOT_EXTENSION_TARGET],
            skipped: [],
        });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe(`lint\n--\n${DOT_EXTENSION_TARGET}\n`);
    });

    it.each([
        ['src/App.vue', 'M'],
        ['src/App.vue', 'A'],
        ['src/App.svelte', 'M'],
        ['src/App.svelte', 'A'],
        ['src/App.astro', 'M'],
        ['src/App.astro', 'A'],
    ])('lints %s framework source with change status %s through focused lint', (path, status) => {
        let before: Record<string, string> = {};
        if (status === 'M') {
            before = { [path]: '<template>before</template>\n' };
        }
        const fixture = integrationFixture(before, { [path]: '<template>after</template>\n' });
        const plan = fixture.plan();

        expect(plan).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path, status }],
            files: [path],
            skipped: [],
        });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe(`lint\n--\n${path}\n`);
    });

    it('skips a non-ESLint-scope source file that all three lint passes ignore', () => {
        const fixture = integrationFixture(
            { [WASM]: 'export const probe = 1;\n' },
            { [WASM]: 'export const probe = 2;\n' }
        );
        const plan = fixture.plan();

        expect(plan).toEqual({
            mode: 'skipped',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path: WASM, status: 'M' }],
            skipped: [{ path: WASM, reason: 'not-a-lint-target' }],
        });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(0);
        expect(result.invoked).toBe('');
        expect(result.stdout).toContain(`lint: skip ${WASM} (not-a-lint-target)`);
        expect(result.stdout).toContain('lint: no changed or added lint targets');
    });

    it('lints a normally skipped target when a nested oxlint config exists', () => {
        const nested = 'src/modules/Example/.oxlintrc.json';
        const fixture = integrationFixture(
            { [nested]: '{"ignorePatterns":[]}\n', [WASM]: 'export const probe = 1;\n' },
            { [WASM]: 'export const probe = 2;\n' }
        );
        const plan = fixture.plan();

        expect(plan).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path: WASM, status: 'M' }],
            files: [WASM],
            skipped: [],
        });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe(`lint\n--\n${WASM}\n`);
    });

    it('lints a normally skipped target when a tracked config exists above the lint roots', () => {
        const config = 'tests/.oxlintrc.json';
        const fixture = integrationFixture(
            { [config]: '{"ignorePatterns":[]}\n', [WASM]: 'export const probe = 1;\n' },
            { [WASM]: 'export const probe = 2;\n' }
        );
        const plan = fixture.plan();

        expect(plan).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path: WASM, status: 'M' }],
            files: [WASM],
            skipped: [],
        });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe(`lint\n--\n${WASM}\n`);
    });

    it('lints a normally skipped target when a root oxlint config uses extends', () => {
        const extended = `${JSON.stringify(
            { extends: ['./.oxlintrc.json'], ignorePatterns: [WASM_IGNORE] },
            null,
            4
        )}\n`;
        const fixture = integrationFixture(
            { '.oxlintrc.json': extended, [WASM]: 'export const probe = 1;\n' },
            { [WASM]: 'export const probe = 2;\n' }
        );
        const plan = fixture.plan();

        expect(plan).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path: WASM, status: 'M' }],
            files: [WASM],
            skipped: [],
        });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe(`lint\n--\n${WASM}\n`);
    });

    it.each([
        ['.oxlintrc', '{"ignorePatterns":[]}\n'],
        ['.oxlintrc.jsonc', '{"ignorePatterns":[]}\n'],
        ['oxlint.config.ts', 'export default {};\n'],
    ])('lints a normally skipped target when the root %s config exists', (config, content) => {
        const fixture = integrationFixture(
            { [config]: content, [WASM]: 'export const probe = 1;\n' },
            { [WASM]: 'export const probe = 2;\n' }
        );
        const plan = fixture.plan();

        expect(plan).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path: WASM, status: 'M' }],
            files: [WASM],
            skipped: [],
        });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe(`lint\n--\n${WASM}\n`);
    });

    it('lints a normally skipped target when a tracked eslintignore exists', () => {
        const fixture = integrationFixture(
            { '.eslintignore': 'dist/\n', [WASM]: 'export const probe = 1;\n' },
            { [WASM]: 'export const probe = 2;\n' }
        );
        const plan = fixture.plan();

        expect(plan).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path: WASM, status: 'M' }],
            files: [WASM],
            skipped: [],
        });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe(`lint\n--\n${WASM}\n`);
    });

    it('lints a normally skipped target when an Oxlint ignore pattern is negated', () => {
        const negated = `${JSON.stringify(
            {
                ignorePatterns: [
                    ROUTE_TREE,
                    WASM_IGNORE,
                    'scripts/**/*.mjs',
                    `!${WASM_KEEP}`,
                    KEPT_BY_PLUGINS,
                    KEPT_BY_QUALITY,
                ],
            },
            null,
            4
        )}\n`;
        const fixture = integrationFixture(
            { '.oxlintrc.json': negated, [WASM_KEEP]: 'export const keep = 1;\n' },
            { [WASM_KEEP]: 'export const keep = 2;\n' }
        );
        const plan = fixture.plan();

        expect(plan).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path: WASM_KEEP, status: 'M' }],
            files: [WASM_KEEP],
            skipped: [],
        });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe(`lint\n--\n${WASM_KEEP}\n`);
    });

    it.each([
        ['the native oxlint config', KEPT_BY_RC],
        ['the public plugins config', KEPT_BY_PLUGINS],
        ['the oxlint quality config', KEPT_BY_QUALITY],
    ])('lints a changed source file kept as a target only by %s', (_label, path) => {
        const fixture = integrationFixture({ [path]: BEFORE }, { [path]: AFTER });

        expect(fixture.plan()).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path, status: 'M' }],
            files: [path],
            skipped: [],
        });
    });

    it('skips a deleted lint target and still plans the changed target in the same fixture', () => {
        const removed = 'src/helpers/removed.ts';
        const fixture = integrationFixture(
            { [PRODUCT]: BEFORE, [removed]: BEFORE },
            { [PRODUCT]: AFTER },
            { deleted: [removed] }
        );

        expect(fixture.plan()).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: sortByPath([
                { path: removed, status: 'D' },
                { path: PRODUCT, status: 'M' },
            ]),
            files: [PRODUCT],
            skipped: [{ path: removed, reason: 'deleted' }],
        });
    });

    it('plans skipped mode for a deletion-only change and runs no pnpm command', () => {
        const fixture = integrationFixture({ [PRODUCT]: BEFORE }, {}, { deleted: [PRODUCT] });
        const plan = fixture.plan();

        expect(plan).toEqual({
            mode: 'skipped',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path: PRODUCT, status: 'D' }],
            skipped: [{ path: PRODUCT, reason: 'deleted' }],
        });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(0);
        expect(result.invoked).toBe('');
        expect(result.stdout).toContain(`lint: skip ${PRODUCT} (deleted)`);
        expect(result.stdout).toContain('lint: no changed or added lint targets');
        expect(result.stdout).not.toContain('lint:full');
    });

    it('plans skipped mode for a non-lint change and runs no pnpm command', () => {
        const fixture = integrationFixture({ [README]: '# before\n' }, { [README]: '# after\n' });
        const plan = fixture.plan();

        expect(plan).toEqual({
            mode: 'skipped',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path: README, status: 'M' }],
            skipped: [{ path: README, reason: 'not-a-lint-target' }],
        });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(0);
        expect(result.invoked).toBe('');
        expect(result.stdout).toContain(`lint: skip ${README} (not-a-lint-target)`);
        expect(result.stdout).toContain('lint: no changed or added lint targets');
        expect(result.stdout).not.toContain('lint:full');
    });

    it.each([
        ['the prettier ignore file', '.prettierignore', 'dist/\n', 'build/\n'],
        ['the editor config', '.editorconfig', 'root = true\n', 'root = true\n\n'],
    ])('requires the explicit full-lint exception for %s', (_label, path, before, after) => {
        const fixture = integrationFixture({ [path]: before }, { [path]: after });
        const plan = fixture.plan();

        expect(plan).toEqual({ mode: 'full', reason: LINT_FULL_REASON });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe('lint:full\n');
        expect(result.stdout).not.toContain('lint: skip');
        expect(result.stdout).not.toContain('lint: no changed or added lint targets');
    });

    it('treats a rename source as deleted and lints the renamed target', () => {
        const oldPath = 'src/helpers/oldScore.ts';
        const newPath = 'src/helpers/newScore.ts';
        const fixture = integrationFixture({ [oldPath]: BEFORE }, { [newPath]: BEFORE }, { deleted: [oldPath] });
        const plan = fixture.plan();

        expect(plan).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: sortByPath([
                { path: oldPath, status: 'R100' },
                { path: newPath, status: 'R100' },
            ]),
            files: [newPath],
            skipped: [{ path: oldPath, reason: 'deleted' }],
        });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe(`lint\n--\n${newPath}\n`);
        expect(result.invoked).not.toContain(oldPath);
    });

    it('plans a newly added lint target by itself', () => {
        const added = 'src/helpers/added.ts';
        const fixture = integrationFixture({ [PRODUCT]: BEFORE }, { [PRODUCT]: BEFORE, [added]: AFTER });

        expect(fixture.plan()).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path: added, status: 'A' }],
            files: [added],
            skipped: [],
        });
    });

    it('invokes pnpm lint with every changed and added target in planner order', () => {
        const added = 'src/helpers/added.ts';
        const fixture = integrationFixture({ [PRODUCT]: BEFORE }, { [PRODUCT]: AFTER, [added]: AFTER });
        const plan = fixture.plan();

        expect(plan).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: sortByPath([
                { path: added, status: 'A' },
                { path: PRODUCT, status: 'M' },
            ]),
            files: [added, PRODUCT],
            skipped: [],
        });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe(`lint\n--\n${added}\n${PRODUCT}\n`);
    });

    it('sets the PR lint scope flag only for focused pnpm lint invocations', () => {
        const fixture = integrationFixture({ [PRODUCT]: BEFORE }, { [PRODUCT]: AFTER });
        const plan = fixture.plan();
        const run = pnpmRunner(fixture);

        const focused = run(plan, fixture.checkout);
        expect(focused.status, focused.stderr).toBe(7);
        expect(focused.invoked).toBe(`lint\n--\n${PRODUCT}\n`);
        expect(focused.scope).toBe('1');

        const full = run({ mode: 'full', reason: LINT_FULL_REASON }, fixture.checkout);
        expect(full.status, full.stderr).toBe(7);
        expect(full.invoked).toBe('lint:full\n');
        expect(full.scope).toBe('');
    });

    it('gives ESLint only its full-scope files in a PR-focused lint run', () => {
        const targets = [
            'src/a.ts',
            'src/.hidden/foo.ts',
            'src/.ts',
            'src/.tsx',
            'src/App.astro',
            'src/App.svelte',
            'src/App.vue',
            DOT_TARGET,
            'electron/main.ts',
            'scripts/.hidden/tool.ts',
            'scripts/.ts',
            'scripts/runLint.ts',
            'tests/e2e/flow.spec.ts',
            'server/index.ts',
            'scripts/lint/sourdaw.mjs',
            'tests/e2e/fixtures/hmrDisconnect/App.js',
            'scripts/tool.mjs',
        ];
        const { result, invocations } = runLintRunner(targets, true);
        expect(result.status, result.stderr).toBe(0);

        const eslint = invocations.find((line) => line.startsWith('exec eslint ')) ?? '';
        const native = invocations.find((line) => line.startsWith('exec oxlint --no-error-on-unmatched-pattern')) ?? '';
        const plugins = invocations.find((line) => line.includes('--config=.oxlint-plugins.json')) ?? '';
        const quality = invocations.find((line) => line.includes('--config=.oxlint-quality.json')) ?? '';
        const eslintTokens = eslint.split(' ');

        for (const target of [
            'src/a.ts',
            'src/.hidden/foo.ts',
            'src/.ts',
            'src/.tsx',
            DOT_TARGET,
            'electron/main.ts',
            'scripts/.hidden/tool.ts',
            'scripts/.ts',
            'scripts/runLint.ts',
            'tests/e2e/flow.spec.ts',
            'server/index.ts',
            'scripts/lint/sourdaw.mjs',
        ]) {
            expect(eslintTokens).toContain(target);
        }
        expect(eslintTokens).not.toContain('tests/e2e/fixtures/hmrDisconnect/App.js');
        expect(eslintTokens).not.toContain('scripts/tool.mjs');
        for (const target of ['src/App.astro', 'src/App.svelte', 'src/App.vue']) {
            expect(eslintTokens).not.toContain(target);
        }

        for (const line of [native, plugins, quality]) {
            const tokens = line.split(' ');
            for (const target of targets) {
                expect(tokens).toContain(target);
            }
        }
    });

    it('runs only the Oxlint passes when a PR-focused run has no ESLint-scope files', () => {
        const targets = ['tests/e2e/fixtures/hmrDisconnect/App.js', 'scripts/tool.mjs'];
        const { result, invocations } = runLintRunner(targets, true);
        expect(result.status, result.stderr).toBe(0);
        expect(invocations.some((line) => line.startsWith('exec eslint '))).toBe(false);

        const native = invocations.find((line) => line.startsWith('exec oxlint --no-error-on-unmatched-pattern')) ?? '';
        const plugins = invocations.find((line) => line.includes('--config=.oxlint-plugins.json')) ?? '';
        const quality = invocations.find((line) => line.includes('--config=.oxlint-quality.json')) ?? '';

        for (const line of [native, plugins, quality]) {
            for (const target of targets) {
                expect(line).toContain(target);
            }
        }
    });

    it('invokes every engine with an ESLint-scope target that all Oxlint passes ignore', () => {
        const targets = [ROUTE_TREE];
        const { result, invocations } = runLintRunner(targets, true);
        expect(result.status, result.stderr).toBe(0);

        const eslint = invocations.find((line) => line.startsWith('exec eslint ')) ?? '';
        const native = invocations.find((line) => line.startsWith('exec oxlint --no-error-on-unmatched-pattern')) ?? '';
        const plugins = invocations.find((line) => line.includes('--config=.oxlint-plugins.json')) ?? '';
        const quality = invocations.find((line) => line.includes('--config=.oxlint-quality.json')) ?? '';

        expect(plugins).toContain('--no-error-on-unmatched-pattern');
        for (const line of [eslint, native, plugins, quality]) {
            expect(line).toContain(ROUTE_TREE);
        }
    });

    it('runs every focused engine with a lintable target alongside an ignored target', () => {
        const targets = [ROUTE_TREE, PRODUCT];
        const { result, invocations } = runLintRunner(targets, true);
        expect(result.status, result.stderr).toBe(0);

        const eslint = invocations.find((line) => line.startsWith('exec eslint ')) ?? '';
        const native = invocations.find((line) => line.startsWith('exec oxlint --no-error-on-unmatched-pattern')) ?? '';
        const plugins = invocations.find((line) => line.includes('--config=.oxlint-plugins.json')) ?? '';
        const quality = invocations.find((line) => line.includes('--config=.oxlint-quality.json')) ?? '';

        expect(plugins).toContain('--no-error-on-unmatched-pattern');
        for (const line of [eslint, native, plugins, quality]) {
            for (const target of targets) {
                expect(line).toContain(target);
            }
        }
    });

    it('selects every changed target without a file-count cap', () => {
        const paths = Array.from({ length: 21 }, (_element, index) => `src/helpers/score-${index}.ts`);
        const before = Object.fromEntries(paths.map((path) => [path, BEFORE]));
        const after = Object.fromEntries(paths.map((path) => [path, AFTER]));
        const fixture = integrationFixture(before, after);
        const plan = fixture.plan();
        const sortedPaths = [...paths].sort();

        expect(plan).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: sortByPath(paths.map((path) => ({ path, status: 'M' }))),
            files: sortedPaths,
            skipped: [],
        });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe(`lint\n--\n${sortedPaths.join('\n')}\n`);
        expect(result.invoked).not.toContain('lint:full');
    });

    it.each([
        ['a custom lint rule', 'scripts/lint/sourdaw.mjs', 'export default {};\n', 'export default { rule: true };\n'],
        [
            'a craft rule',
            'scripts/oxlintCraft/qualityRules.mjs',
            'export default {};\n',
            'export default { rule: true };\n',
        ],
        [
            'a craft rule declaration',
            'scripts/oxlintCraft/plugin.d.mts',
            'export {};\n',
            'export type Rule = string;\n',
        ],
        ['a lint fix config', 'scripts/lint/oxlint-ternary-fix.json', '{"rules":[]}\n', '{"rules":["x"]}\n'],
        ['the lint target list', 'scripts/lintTargets.ts', 'export const before = 1;\n', 'export const after = 1;\n'],
        [
            'the lint quality budget',
            'scripts/lintQualityBudget.ts',
            'export const before = 1;\n',
            'export const after = 1;\n',
        ],
        ['the lint size ceilings', 'scripts/lintSizeCeilings.json', '{}\n', '{"scripts/runLint.ts":600}\n'],
        [
            'the lint size ceiling rules',
            'scripts/lintSizeCeilings.ts',
            'export const before = 1;\n',
            'export const after = 1;\n',
        ],
        [
            'the native oxlint config',
            '.oxlintrc.json',
            DEFAULT_CONFIGS['.oxlintrc.json'],
            `${JSON.stringify({ ignorePatterns: [ROUTE_TREE, 'scripts/**/*.mjs', 'src/extra.ts'] }, null, 4)}\n`,
        ],
        [
            'the public plugins config',
            '.oxlint-plugins.json',
            DEFAULT_CONFIGS['.oxlint-plugins.json'],
            `${JSON.stringify({ ignorePatterns: [ROUTE_TREE, 'src/extra.ts'] }, null, 4)}\n`,
        ],
        [
            'the oxlint quality config',
            '.oxlint-quality.json',
            DEFAULT_CONFIGS['.oxlint-quality.json'],
            `${JSON.stringify({ ignorePatterns: [ROUTE_TREE, 'scripts/**/*.mjs', 'src/extra.ts'] }, null, 4)}\n`,
        ],
        ['the eslint config', 'eslint.config.mjs', 'export default [];\n', 'export default [{ rules: {} }];\n'],
        ['the oxlint quality baseline', 'oxlint-quality-baseline.json', '{"rules":[]}\n', '{"rules":["x"]}\n'],
        ['the eslint suppressions', 'eslint-suppressions.json', '{}\n', '{"rule":1}\n'],
        ['the eslint ignore file', '.eslintignore', 'dist/\n', 'build/\n'],
        ['the git ignore file', '.gitignore', 'dist/\n', 'build/\n'],
        ['the oxlint suppressions', 'oxlint-suppressions.json', '{}\n', '{"rule":1}\n'],
        [
            'the alternate JSONC oxlint config',
            '.oxlintrc.jsonc',
            '{"ignorePatterns":[]}\n',
            '{"ignorePatterns":["src/extra.ts"]}\n',
        ],
        [
            'the alternate oxlint config',
            '.oxlintrc',
            '{"ignorePatterns":[]}\n',
            '{"ignorePatterns":["src/extra.ts"]}\n',
        ],
        [
            'an oxlint config module',
            'oxlint.config.ts',
            'export default {};\n',
            'export default { ignorePatterns: [] };\n',
        ],
        [
            'a nested oxlint config module',
            'src/modules/Example/oxlint.config.mjs',
            'export default {};\n',
            'export default { ignorePatterns: [] };\n',
        ],
        ['the prettier config', '.prettierrc', '{"singleQuote":true}\n', '{"singleQuote":false}\n'],
        ['a prettier config file', '.prettierrc.json', '{"singleQuote":true}\n', '{"singleQuote":false}\n'],
        [
            'a prettier config module',
            'prettier.config.mjs',
            'export default {};\n',
            'export default { singleQuote: false };\n',
        ],
        ['the root tsconfig', 'tsconfig.json', '{"compilerOptions":{}}\n', '{"compilerOptions":{"strict":true}}\n'],
        [
            'the tests tsconfig',
            'tests/tsconfig.json',
            '{"compilerOptions":{}}\n',
            '{"compilerOptions":{"strict":true}}\n',
        ],
        [
            'the server tsconfig',
            'server/tsconfig.json',
            '{"compilerOptions":{}}\n',
            '{"compilerOptions":{"strict":true}}\n',
        ],
        [
            'the server test tsconfig',
            'server/__tests__/tsconfig.json',
            '{"compilerOptions":{}}\n',
            '{"compilerOptions":{"strict":true}}\n',
        ],
        [
            'the electron tsconfig',
            'electron/tsconfig.json',
            '{"compilerOptions":{}}\n',
            '{"compilerOptions":{"strict":true}}\n',
        ],
        [
            'the scripts tsconfig',
            'scripts/tsconfig.json',
            '{"compilerOptions":{}}\n',
            '{"compilerOptions":{"strict":true}}\n',
        ],
        [
            'a nested oxlint config',
            'src/modules/Example/.oxlintrc.json',
            '{"ignorePatterns":[]}\n',
            '{"ignorePatterns":["src/example.ts"]}\n',
        ],
        [
            'a nested eslint config',
            'src/modules/Example/eslint.config.js',
            'export default [];\n',
            'export default [{}];\n',
        ],
        [
            'a fixture tsconfig',
            'tests/e2e/fixtures/hmrDisconnect/tsconfig.json',
            '{"compilerOptions":{}}\n',
            '{"compilerOptions":{"strict":true}}\n',
        ],
    ])('requires the explicit full-lint exception for %s', (_label, path, before, after) => {
        const fixture = integrationFixture({ [path]: before }, { [path]: after });
        const plan = fixture.plan();

        expect(plan).toEqual({ mode: 'full', reason: LINT_FULL_REASON });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe('lint:full\n');
        expect(result.stdout).toContain(`lint: full repository lint required: ${LINT_FULL_REASON}`);
    });

    it('requires the explicit full-lint exception for the native and preflight config files', () => {
        for (const path of [
            '.oxlint-preflight-native.json',
            '.oxlint-preflight-quality.json',
            'tsconfig.eslint.json',
            'tsconfig.eslint-config.json',
            'eslint.size-baseline.mjs',
            'eslint.size-baseline.d.mts',
            'oxlint.craft-baseline.mjs',
            'oxlint.craft-baseline.d.mts',
        ]) {
            const fixture = integrationFixture({ [path]: '{}\n' }, { [path]: '{}\n\n' });
            expect(fixture.plan(), path).toEqual({ mode: 'full', reason: LINT_FULL_REASON });
        }
    });

    it('requires the explicit full-lint exception when a config file is deleted', () => {
        const fixture = integrationFixture(
            { '.oxlintrc.json': DEFAULT_CONFIGS['.oxlintrc.json'] },
            {},
            { deleted: ['.oxlintrc.json'] }
        );

        expect(fixture.plan()).toEqual({ mode: 'full', reason: LINT_FULL_REASON });
    });

    it('runs full lint when a focused plan hides an oxlint config change as a skipped target', () => {
        const changed = `${JSON.stringify(
            {
                ignorePatterns: [ROUTE_TREE, 'scripts/**/*.mjs', KEPT_BY_PLUGINS, KEPT_BY_QUALITY, 'src/extra.ts'],
            },
            null,
            4
        )}\n`;
        const fixture = integrationFixture({ [PRODUCT]: BEFORE }, { [PRODUCT]: AFTER, '.oxlintrc.json': changed });
        const plan = fixture.plan();

        expect(plan).toEqual({ mode: 'full', reason: LINT_FULL_REASON });

        const run = pnpmRunner(fixture);
        const result = run(
            {
                mode: 'files',
                checkout: fixture.checkout,
                diff: fixture.integration().diff,
                changes: sortByPath([
                    { path: '.oxlintrc.json', status: 'M' },
                    { path: PRODUCT, status: 'M' },
                ]),
                files: [PRODUCT],
                skipped: [{ path: '.oxlintrc.json', reason: 'not-a-lint-target' }],
            },
            fixture.checkout
        );
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe('lint:full\n');
        expect(result.stdout).not.toContain('lint\n--\n');
    });

    it('requires the explicit full-lint exception when the oxlint suppression file is added alone', () => {
        const fixture = integrationFixture({}, { 'oxlint-suppressions.json': '{}\n' });
        const plan = fixture.plan();

        expect(plan).toEqual({ mode: 'full', reason: LINT_FULL_REASON });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe('lint:full\n');
        expect(result.stdout).not.toContain('lint: skip');
        expect(result.stdout).not.toContain('lint: no changed or added lint targets');
    });

    it('requires the explicit full-lint exception when the oxlint suppression file is deleted', () => {
        const fixture = integrationFixture(
            { 'oxlint-suppressions.json': '{}\n' },
            {},
            { deleted: ['oxlint-suppressions.json'] }
        );

        expect(fixture.plan()).toEqual({ mode: 'full', reason: LINT_FULL_REASON });
    });

    it.each([
        ['a general lint runner', 'scripts/runLint.ts'],
        ['the lint planner', 'scripts/prLintPlan.ts'],
        ['the lint scope runner', 'scripts/prLintScope.ts'],
        ['the validation scope planner', 'scripts/prValidationScope.ts'],
        ['a lint test helper', 'scripts/lint/__tests__/helper.ts'],
        ['a craft test spec', 'scripts/oxlintCraft/__tests__/plugin.spec.ts'],
    ])('lints the changed lint-supporting source %s without treating it as a rule or config', (_label, path) => {
        const fixture = integrationFixture(
            { [path]: 'export const before = 1;\n' },
            { [path]: 'export const after = 1;\n' }
        );

        expect(fixture.plan()).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path, status: 'M' }],
            files: [path],
            skipped: [],
        });
    });

    it('skips a documentation file under the lint tooling directories', () => {
        const path = 'scripts/lint/README.md';
        const fixture = integrationFixture({ [path]: '# before\n' }, { [path]: '# after\n' });

        expect(fixture.plan()).toEqual({
            mode: 'skipped',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: [{ path, status: 'M' }],
            skipped: [{ path, reason: 'not-a-lint-target' }],
        });
    });

    it('logs each declared skip and invokes pnpm lint with only the selected targets', () => {
        const fixture = integrationFixture(
            {
                [PRODUCT]: BEFORE,
                [README]: '# before\n',
                [RUST]: 'fn before() {}\n',
                [PACKAGE]: '{"name":"before"}\n',
            },
            {
                [PRODUCT]: AFTER,
                [README]: '# after\n',
                [RUST]: 'fn after() {}\n',
                [PACKAGE]: '{"name":"after"}\n',
            }
        );
        const plan = fixture.plan();

        expect(plan.mode).toBe('files');

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe(`lint\n--\n${PRODUCT}\n`);
        for (const path of [README, RUST, PACKAGE]) {
            expect(result.stdout).toContain(`lint: skip ${path} (not-a-lint-target)`);
        }
        expect(result.stdout).not.toContain('lint:full');
    });

    it('falls back to full lint when a changed target is dropped from files or declared skipped', () => {
        const fixture = integrationFixture(
            { [PRODUCT]: BEFORE, [OTHER]: BEFORE },
            { [PRODUCT]: AFTER, [OTHER]: AFTER }
        );
        const plan = fixture.plan();

        expect(plan).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: fixture.integration().diff,
            changes: sortByPath([
                { path: PRODUCT, status: 'M' },
                { path: OTHER, status: 'M' },
            ]),
            files: [OTHER, PRODUCT],
            skipped: [],
        });

        const run = pnpmRunner(fixture);
        const dropped = run({ ...plan, files: [PRODUCT] }, fixture.checkout);
        expect(dropped.status, dropped.stderr).toBe(7);
        expect(dropped.invoked).toBe('lint:full\n');
        expect(dropped.stdout).not.toContain('lint\n--\n');

        const moved = run(
            { ...plan, files: [PRODUCT], skipped: [{ path: OTHER, reason: 'not-a-lint-target' }] },
            fixture.checkout
        );
        expect(moved.status, moved.stderr).toBe(7);
        expect(moved.invoked).toBe('lint:full\n');
        expect(moved.stdout).not.toContain('lint\n--\n');
    });

    it('falls back to full lint when a changed target is removed from changes, files and skipped', () => {
        const fixture = integrationFixture(
            { [PRODUCT]: BEFORE, [OTHER]: BEFORE },
            { [PRODUCT]: AFTER, [OTHER]: AFTER }
        );
        const plan = fixture.plan();
        if (plan.mode !== 'files') {
            throw new Error('expected a focused lint plan');
        }

        expect(plan.diff).toBe(fixture.integration().diff);
        expect(plan.changes).toEqual(
            sortByPath([
                { path: PRODUCT, status: 'M' },
                { path: OTHER, status: 'M' },
            ])
        );

        const run = pnpmRunner(fixture);
        const removed = run(
            {
                ...plan,
                changes: plan.changes.filter(({ path }) => path === PRODUCT),
                files: [PRODUCT],
                skipped: [],
            },
            fixture.checkout
        );
        expect(removed.status, removed.stderr).toBe(7);
        expect(removed.invoked).toBe('lint:full\n');
        expect(removed.stdout).not.toContain('lint\n--\n');
    });

    it('falls back to full lint when a skipped plan contains a changed lint target', () => {
        const fixture = integrationFixture({ [PRODUCT]: BEFORE }, { [PRODUCT]: AFTER });

        const run = pnpmRunner(fixture);
        const result = run(
            {
                mode: 'skipped',
                checkout: fixture.checkout,
                diff: `M\0${PRODUCT}\0`,
                changes: [{ path: PRODUCT, status: 'M' }],
                skipped: [],
            },
            fixture.checkout
        );
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe('lint:full\n');
        expect(result.stdout).not.toContain('lint: skip');
        expect(result.stdout).not.toContain('lint: no changed or added lint targets');
    });

    it('falls back to full lint when changes omit a target but files still match the diff', () => {
        const fixture = integrationFixture(
            { [PRODUCT]: BEFORE, [OTHER]: BEFORE },
            { [PRODUCT]: AFTER, [OTHER]: AFTER }
        );
        const plan = fixture.plan();
        if (plan.mode !== 'files') {
            throw new Error('expected a focused lint plan');
        }

        const run = pnpmRunner(fixture);
        const result = run({ ...plan, changes: [{ path: PRODUCT, status: 'M' }] }, fixture.checkout);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe('lint:full\n');
        expect(result.stdout).not.toContain('lint\n--\n');
    });

    it('falls back to full lint for a deletion record whose file still exists', () => {
        const fixture = integrationFixture(
            { [PRODUCT]: BEFORE, [OTHER]: BEFORE },
            { [PRODUCT]: AFTER, [OTHER]: AFTER }
        );
        const diff = `D\0${PRODUCT}\0M\0${OTHER}\0`;
        const integration = { ...fixture.integration(), diff };

        expect(planPrLint(fixture.root, fixture.head, integration)).toEqual({ mode: 'full' });

        const run = pnpmRunner(fixture);
        const result = run(
            {
                mode: 'files',
                checkout: fixture.checkout,
                diff,
                changes: sortByPath([
                    { path: PRODUCT, status: 'D' },
                    { path: OTHER, status: 'M' },
                ]),
                files: [OTHER],
                skipped: [{ path: PRODUCT, reason: 'deleted' }],
            },
            fixture.checkout
        );
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe('lint:full\n');
        expect(result.stdout).not.toContain('lint\n--\n');
    });

    it('falls back to full lint for a deletion record whose path is an existing symlink', () => {
        const symlinkPath = 'src/helpers/symlinked.ts';
        const fixture = integrationFixture({ [OTHER]: BEFORE }, { [OTHER]: AFTER });
        symlinkSync(join(fixture.root, OTHER), join(fixture.root, symlinkPath));
        const diff = `D\0${symlinkPath}\0M\0${OTHER}\0`;
        const integration = { ...fixture.integration(), diff };

        expect(planPrLint(fixture.root, fixture.head, integration)).toEqual({ mode: 'full' });

        const run = pnpmRunner(fixture);
        const result = run(
            {
                mode: 'files',
                checkout: fixture.checkout,
                diff,
                changes: sortByPath([
                    { path: symlinkPath, status: 'D' },
                    { path: OTHER, status: 'M' },
                ]),
                files: [OTHER],
                skipped: [{ path: symlinkPath, reason: 'deleted' }],
            },
            fixture.checkout
        );
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe('lint:full\n');
        expect(result.stdout).not.toContain('lint\n--\n');
    });

    it('falls back to full lint for a rename destination that is an existing symlink', () => {
        const oldPath = 'src/helpers/oldScore.ts';
        const newPath = 'src/helpers/newScore.ts';
        const fixture = integrationFixture({ [OTHER]: BEFORE }, { [OTHER]: AFTER });
        symlinkSync(join(fixture.root, 'missing-target.ts'), join(fixture.root, newPath));
        const diff = `R100\0${oldPath}\0${newPath}\0M\0${OTHER}\0`;
        const integration = { ...fixture.integration(), diff };

        expect(planPrLint(fixture.root, fixture.head, integration)).toEqual({ mode: 'full' });

        const run = pnpmRunner(fixture);
        const result = run(
            {
                mode: 'files',
                checkout: fixture.checkout,
                diff,
                changes: sortByPath([
                    { path: oldPath, status: 'R100' },
                    { path: newPath, status: 'R100' },
                    { path: OTHER, status: 'M' },
                ]),
                files: [OTHER],
                skipped: [
                    { path: newPath, reason: 'deleted' },
                    { path: oldPath, reason: 'deleted' },
                ],
            },
            fixture.checkout
        );
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe('lint:full\n');
        expect(result.stdout).not.toContain('lint\n--\n');
    });

    it('falls back to full lint for a modification record whose file is missing', () => {
        const fixture = integrationFixture(
            { [PRODUCT]: BEFORE, [OTHER]: BEFORE },
            { [OTHER]: AFTER },
            { deleted: [PRODUCT] }
        );
        const diff = `M\0${PRODUCT}\0M\0${OTHER}\0`;
        const integration = { ...fixture.integration(), diff };

        expect(planPrLint(fixture.root, fixture.head, integration)).toEqual({ mode: 'full' });

        const run = pnpmRunner(fixture);
        const result = run(
            {
                mode: 'files',
                checkout: fixture.checkout,
                diff,
                changes: sortByPath([
                    { path: PRODUCT, status: 'M' },
                    { path: OTHER, status: 'M' },
                ]),
                files: [OTHER],
                skipped: [{ path: PRODUCT, reason: 'deleted' }],
            },
            fixture.checkout
        );
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe('lint:full\n');
        expect(result.stdout).not.toContain('lint\n--\n');
    });

    it('focuses on changed lint targets when the checkout is the candidate head', () => {
        const fixture = integrationFixture({ [PRODUCT]: BEFORE }, { [PRODUCT]: AFTER });
        fixture.git('checkout', '-q', '--detach', fixture.head);
        const integration = fixture.integration();

        expect(integration.checkout).toBe(fixture.head);
        const plan = planPrLint(fixture.root, fixture.head, integration);
        expect(plan).toEqual({
            mode: 'files',
            checkout: fixture.head,
            diff: integration.diff,
            changes: [{ path: PRODUCT, status: 'M' }],
            files: [PRODUCT],
            skipped: [],
        });

        const run = pnpmRunner(fixture);
        const result = run(plan, fixture.head);
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe(`lint\n--\n${PRODUCT}\n`);
    });

    it('falls back to full lint for stale, mismatched and malformed plans', () => {
        const fixture = integrationFixture({ [PRODUCT]: BEFORE }, { [PRODUCT]: AFTER });
        const plan = fixture.plan();
        expect(plan.mode).toBe('files');
        const run = pnpmRunner(fixture);

        const stale = run({ ...plan, checkout: fixture.head }, fixture.head);
        expect(stale.status, stale.stderr).toBe(7);
        expect(stale.invoked).toBe('lint:full\n');

        const mismatched = run(plan, fixture.head);
        expect(mismatched.status, mismatched.stderr).toBe(7);
        expect(mismatched.invoked).toBe('lint:full\n');

        const malformed = run({ ...plan, extra: true }, fixture.checkout);
        expect(malformed.status, malformed.stderr).toBe(7);
        expect(malformed.invoked).toBe('lint:full\n');
    });

    it('falls back to full lint for an unsafe lint target path', () => {
        const unsafe = 'src/helpers/weird[1].ts';
        const fixture = integrationFixture({ [unsafe]: BEFORE }, { [unsafe]: AFTER });

        expect(fixture.plan()).toEqual({ mode: 'full' });

        const diff = fixture.integration().diff;
        const run = pnpmRunner(fixture);
        const result = run(
            {
                mode: 'files',
                checkout: fixture.checkout,
                diff,
                changes: [{ path: unsafe, status: 'M' }],
                files: [unsafe],
                skipped: [],
            },
            fixture.checkout
        );
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe('lint:full\n');
    });

    it('falls back to full lint when a present lint config is malformed', () => {
        const fixture = integrationFixture({ '.oxlintrc.json': '{', [PRODUCT]: BEFORE }, { [PRODUCT]: AFTER });

        expect(fixture.plan()).toEqual({ mode: 'full' });

        const diff = fixture.integration().diff;
        const run = pnpmRunner(fixture);
        const result = run(
            {
                mode: 'files',
                checkout: fixture.checkout,
                diff,
                changes: [{ path: PRODUCT, status: 'M' }],
                files: [PRODUCT],
                skipped: [],
            },
            fixture.checkout
        );
        expect(result.status, result.stderr).toBe(7);
        expect(result.invoked).toBe('lint:full\n');
    });

    it('plans the unit spec and product targets sorted on the integration first parent', () => {
        const fixture = integrationFixture(
            { [PRODUCT]: BEFORE, [UNIT_SPEC]: SPEC_BEFORE },
            { [PRODUCT]: AFTER, [UNIT_SPEC]: SPEC_AFTER }
        );
        fixture.write('diff-order', `${PRODUCT}\n${UNIT_SPEC}\n`);
        fixture.git('config', 'diff.orderFile', 'diff-order');

        const integration = fixture.integration();
        expect(integration).toEqual({
            checkout: fixture.checkout,
            firstParent: fixture.firstParent,
            diff: `M\0${PRODUCT}\0M\0${UNIT_SPEC}\0`,
            diffSummary: [],
        });
        expect(fixture.plan()).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: integration.diff,
            changes: sortByPath([
                { path: PRODUCT, status: 'M' },
                { path: UNIT_SPEC, status: 'M' },
            ]),
            files: [UNIT_SPEC, PRODUCT],
            skipped: [],
        });
    });
});
