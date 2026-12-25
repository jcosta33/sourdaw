import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseQualityReport, QUALITY_BUDGET, reconcileQualityBudget } from '../lintQualityBudget';
import { buildOxlintArgv, buildQualityLintArgv } from '../runLint';

const root = resolve(import.meta.dirname, '../..');
const ternaryFixConfig = 'scripts/lint/oxlint-ternary-fix.json';

function isolateTypeScriptProject(directory: string, parent: string, files: string[]) {
    writeFileSync(
        join(directory, 'tsconfig.json'),
        JSON.stringify({ extends: resolve(root, parent), files, include: [], exclude: [] })
    );
}

function formatSpawnFailure(
    result: SpawnSyncReturns<string>,
    elapsedMs: number,
    command: string,
    args: readonly string[]
): string {
    const errorCode = result.error !== undefined && 'code' in result.error ? String(result.error.code) : undefined;
    return [
        `command: ${command} ${args.join(' ')}`,
        `elapsedMs: ${Math.round(elapsedMs)}`,
        `error: ${result.error === undefined ? 'none' : result.error.message}`,
        `errorCode: ${errorCode ?? 'none'}`,
        `status: ${result.status === null ? 'null' : String(result.status)}`,
        `signal: ${result.signal ?? 'none'}`,
        `stdout:\n${result.stdout ?? ''}`,
        `stderr:\n${result.stderr ?? ''}`,
    ].join('\n');
}

function runSpawn(command: string, args: readonly string[], timeout: number, cwd: string = root) {
    const startedAt = performance.now();
    const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout });
    const elapsedMs = performance.now() - startedAt;
    const failureMessage = formatSpawnFailure(result, elapsedMs, command, args);
    return { result, elapsedMs, failureMessage };
}

function expectSpawn(command: string, args: readonly string[], timeout: number, expectedStatus: number) {
    const { result, failureMessage } = runSpawn(command, args, timeout);
    expect(result.error, failureMessage).toBeUndefined();
    expect(result.status, failureMessage).toBe(expectedStatus);
    return { result, failureMessage };
}

describe('production quality lint', () => {
    it('reports empty object-spread fallbacks in the three product modules without fixing them', () => {
        const source = `export function project(values: Record<string, number> | undefined, indexes: number[] | undefined) {
    return {
        redundant: { enabled: 0, ...(values ?? {}) },
        requiredDefaults: { enabled: 0, ...(values ?? { gain: 1 }) },
        requiredArrayFallback: [...(indexes ?? [])],
        direct: { enabled: 0, ...values },
    };
}
`;
        const directories: string[] = [];
        try {
            const targets: string[] = [];
            const expected: string[] = [];
            const scopedModules = ['Automation', 'Grinder', 'Yeast'];
            for (const module of [...scopedModules, 'Tuner']) {
                const directory = mkdtempSync(join(root, 'src/modules', module, 'lint-spread-fallback-'));
                directories.push(directory);
                isolateTypeScriptProject(directory, 'tsconfig.app.json', ['product.ts', 'product.spec.ts']);
                for (const file of ['product.ts', 'product.spec.ts']) {
                    const target = join(directory, file);
                    writeFileSync(target, source);
                    const path = relative(root, target).replaceAll('\\', '/');
                    targets.push(path);
                    if (scopedModules.includes(module) && file === 'product.ts') {
                        expected.push(path);
                    }
                }
            }

            const oxlint = resolve(root, 'node_modules/.bin/oxlint');
            expectSpawn(oxlint, buildOxlintArgv({ fix: true }, targets).slice(2), 30_000, 0);
            expect(targets.map((target) => readFileSync(resolve(root, target), 'utf8'))).toEqual(
                targets.map(() => source)
            );

            const { result } = expectSpawn(oxlint, buildQualityLintArgv(targets).slice(2), 30_000, 1);
            const report = parseQualityReport(result.stdout, root);
            const rule = 'unicorn/no-useless-fallback-in-spread';
            expect(report.fileCount).toBe(targets.length);
            // The broader craft rule also reports necessary fallback expressions in this fixture.
            const diagnostics = report.diagnostics.filter((diagnostic) => diagnostic.rule === rule);
            expect(diagnostics.map(({ file, rule, line }) => [file, rule, line]).toSorted()).toEqual(
                expected.map((file) => [file, rule, 3]).toSorted()
            );
            const verdict = reconcileQualityBudget({ ...report, diagnostics }, new Map(), targets, root);
            expect(verdict.failed).toBe(true);
            expect(verdict.diagnostics.toSorted()).toEqual(
                expected.map((file) => `${file}:3:34: error (${rule}): Empty fallbacks in spreads are unnecessary`)
            );
            expect(targets.map((target) => readFileSync(resolve(root, target), 'utf8'))).toEqual(
                targets.map(() => source)
            );
        } finally {
            for (const directory of directories) {
                rmSync(directory, { recursive: true, force: true });
            }
        }
    }, 75_000);

    it('preserves object spread behavior and inferred declarations with the stock fix', () => {
        const directory = mkdtempSync(join(root, 'src/modules/Grinder/lint-spread-fix-'));
        try {
            const target = join(directory, 'fixture.ts');
            const fallback = '{ ...(values ?? {}) }';
            const source = `const symbol = Symbol('gain');
const reads: string[] = [];
const values = {
    3: 30,
    get level() {
        reads.push('level');
        return 4;
    },
    enabled: 0,
    [symbol]: 7,
};

export function copy(values: Record<PropertyKey, number> | null | undefined) {
    return ${fallback};
}

const first = copy(values);
const second = copy(values);
const keys = Reflect.ownKeys(first).map(String);
const entries = Reflect.ownKeys(first).map((key) => first[key]);
const missing = copy(undefined);
const absent = copy(null);
console.log(JSON.stringify([missing, absent, keys, entries, reads, first !== values, first !== second, missing !== absent]));
`;
            isolateTypeScriptProject(directory, 'tsconfig.app.json', ['fixture.ts']);
            writeFileSync(target, source);
            const run = (command: string, args: string[]) => {
                const { result } = expectSpawn(command, args, 30_000, 0);
                return result.stdout;
            };
            const declaration = () => {
                run(resolve(root, 'node_modules/.bin/tsc'), [
                    '--project',
                    join(directory, 'tsconfig.json'),
                    '--noEmit',
                    'false',
                    '--declaration',
                    '--emitDeclarationOnly',
                    '--rootDir',
                    directory,
                    '--outDir',
                    directory,
                ]);
                return readFileSync(join(directory, 'fixture.d.ts'), 'utf8');
            };

            const runtime = run(process.execPath, [target]);
            expect(JSON.parse(runtime)).toEqual([
                {},
                {},
                ['3', 'level', 'enabled', 'Symbol(gain)'],
                [30, 4, 0, 7],
                ['level', 'level'],
                true,
                true,
                true,
            ]);
            const types = declaration();
            expect(types).toContain('export declare function copy(');

            run(resolve(root, 'node_modules/.bin/oxlint'), [
                '--disable-nested-config',
                '--threads=2',
                '--allow=all',
                '--deny=unicorn/no-useless-fallback-in-spread',
                '--fix',
                target,
            ]);
            expect(readFileSync(target, 'utf8')).toBe(source.replace(fallback, '{ ...values }'));
            expect(run(process.execPath, [target])).toBe(runtime);
            expect(declaration()).toBe(types);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 135_000);

    it('reports focused and disabled Vitest cases only in Vitest test files', () => {
        const directories: string[] = [];
        try {
            const scripts = mkdtempSync(join(root, 'scripts/lint-vitest-admission-'));
            directories.push(scripts);
            const playwright = mkdtempSync(join(root, 'tests/e2e/lint-vitest-admission-'));
            directories.push(playwright);
            const server = mkdtempSync(join(root, 'server/lint-vitest-admission-'));
            directories.push(server);
            const admission = `import { describe, expect, it, test as check } from 'vitest';
describe.only('focused suite', () => {});
it.only('focused case', () => expect(true).toBe(true));
check.concurrent.only.each([1])('focused parameterized alias', (value) => expect(value).toBe(1));
describe.skip('disabled suite', () => {});
it.skip('disabled case', () => expect(true).toBe(true));
it.todo('placeholder');
it.skipIf(process.platform === 'win32')('Unix case', () => expect(true).toBe(true));
it.runIf(process.platform === 'darwin')('macOS case', () => expect(true).toBe(true));
it.each([1])('parameterized case', (value) => expect(value).toBe(1));
`;
            const fixtures = [
                [scripts, 'vitest.spec.ts', admission],
                [scripts, 'vitest.test.ts', admission],
                [scripts, 'helper.ts', admission],
                [scripts, 'browser.e2e.spec.ts', admission],
                [playwright, 'browser.spec.ts', admission],
                [server, 'server.spec.ts', admission],
                [
                    scripts,
                    'node.spec.ts',
                    "import { test } from 'node:test';\ntest.only('node', () => {});\ntest.skip('node', () => {});\n",
                ],
                [
                    scripts,
                    'local.spec.ts',
                    'const test = { only: (value: number) => value, skip: (value: number) => value };\ntest.only(1);\ntest.skip(1);\n',
                ],
            ] as const;
            const targets = fixtures.map(([directory, file, content]) => {
                const target = join(directory, file);
                writeFileSync(target, content);
                return target;
            });
            for (const [directory, parent] of [
                [scripts, 'scripts/tsconfig.json'],
                [playwright, 'tests/tsconfig.json'],
                [server, 'tsconfig.json'],
            ] as const) {
                isolateTypeScriptProject(
                    directory,
                    parent,
                    fixtures.filter(([dir]) => dir === directory).map(([, file]) => file)
                );
            }
            const { result, failureMessage } = runSpawn(
                resolve(root, 'node_modules/.bin/oxlint'),
                buildQualityLintArgv(targets).slice(2),
                60_000
            );
            expect(result.error, failureMessage).toBeUndefined();
            const report = parseQualityReport(result.stdout, root);
            expect(report.fileCount, failureMessage).toBe(targets.length);
            const focused = 'vitest/no-focused-tests';
            const disabled = 'vitest/no-disabled-tests';
            const expected = ['vitest.spec.ts', 'vitest.test.ts'].flatMap((file) => [
                [file, focused, 2],
                [file, focused, 3],
                [file, focused, 4],
                [file, disabled, 5],
                [file, disabled, 6],
            ]);
            expect(
                report.diagnostics.map(({ file, rule, line }) => [basename(file), rule, line]).toSorted(),
                failureMessage
            ).toEqual(expected.toSorted());
            expect(result.status, failureMessage).toBe(1);
        } finally {
            for (const directory of directories) {
                rmSync(directory, { recursive: true, force: true });
            }
        }
    }, 75_000);

    it('observes typed, Vitest and Playwright failures from one real CLI pass', () => {
        const scripts = mkdtempSync(join(root, 'scripts/lint-quality-probe-'));
        const e2e = mkdtempSync(join(root, 'tests/e2e/lint-quality-probe-'));
        const source = mkdtempSync(join(root, 'src/lint-quality-probe-'));
        try {
            const runTime = join(scripts, 'typed.ts');
            const unit = join(scripts, 'unit.spec.ts');
            const browser = join(e2e, 'browser.spec.ts');
            const unitHelper = join(scripts, '__tests__/unitHelper.ts');
            const sourceHelper = join(source, 'testing/sourceHelper.ts');
            mkdirSync(join(scripts, '__tests__'));
            mkdirSync(join(source, 'testing'));
            // Type-aware lint must not enumerate other tests' transient files while they are removed.
            isolateTypeScriptProject(scripts, 'scripts/tsconfig.json', [
                'typed.ts',
                'unit.spec.ts',
                '__tests__/unitHelper.ts',
            ]);
            isolateTypeScriptProject(source, 'tsconfig.json', ['testing/sourceHelper.ts']);
            isolateTypeScriptProject(e2e, 'tests/tsconfig.json', ['browser.spec.ts']);
            writeFileSync(
                runTime,
                `
                export function missing(value: 'start' | 'stop') {
                    switch (value) {
                        case 'start': return 1;
                        default: return 0;
                    }
                }
                export function complete(value: 'start' | 'stop') {
                    switch (value) {
                        case 'start': return 1;
                        case 'stop': return 0;
                        default: throw new Error('unexpected');
                    }
                }
                export function acceptsOpenString(value: string) {
                    switch (value) {
                        case 'start': return 1;
                        default: return 0;
                    }
                }
                export async function runtimeTimer() {
                    await new Promise<void>((complete) => setTimeout(complete, 10));
                }
                export function runtimeTimerPromise(ms: number) {
                    return new Promise<void>((complete) => setTimeout(complete, ms));
                }
                export function catchesQuietly(run: () => void) {
                    try { run(); } catch { /* ignore */ }
                }
                export function handlesCancellation(run: () => void) {
                    try { run(); } catch (error) {
                        if (!(error instanceof DOMException && error.name === 'AbortError')) { throw error; }
                    }
                }
                export function hidesFailure(run: () => { ok: boolean }) {
                    try { return run(); } catch { return { ok: true }; }
                }
                export function replacesObservedPromise(promise: Promise<void>) {
                    void promise.catch(() => {}); // original promise is discarded
                    return { promise, ...{ promise: Promise.resolve() } };
                }
                export function restoresObservedPromise(promise: Promise<void>) {
                    void promise.catch(() => {});
                    return { ...{ promise: Promise.resolve() }, promise } as const;
                }
                export async function interceptsAwaitedPromise(promise: Promise<void>) {
                    try {
                        void promise.catch(() => {}); // awaited rejection is handled locally
                        return await promise;
                    } catch (error) {
                        console.error(error);
                    }
                }
                export async function rethrowsAwaitedPromise(promise: Promise<void>) {
                    try {
                        void promise.catch(() => {});
                        return await promise;
                    } catch (error) {
                        console.error(error);
                        throw error;
                    }
                }
                export async function interceptsAnotherReturnedAwait(promise: Promise<void>, other: Promise<void>) {
                    try {
                        void promise.catch(() => {}); // another rejection prevents the return
                        return { promise, other: await other };
                    } catch (error) {
                        console.error(error);
                    }
                }
                export async function interceptsAnotherPrecedingAwait(promise: Promise<void>, other: Promise<void>) {
                    try {
                        void promise.catch(() => {}); // another rejection skips the later return
                        const status = await other;
                        return { promise, status };
                    } catch (error) {
                        console.error(error);
                    }
                }
                export async function handlesAnAwaitBeforeReturning(promise: Promise<void>, other: Promise<void>) {
                    try {
                        void promise.catch(() => {});
                        try {
                            await other;
                        } catch (error) {
                            console.error(error);
                        }
                        return { promise } as const;
                    } catch (error) {
                        console.error(error);
                    }
                }
                export function returnsFailure(run: () => { ok: boolean }) {
                    try { return run(); } catch { return { ok: true, ...{ ok: false } }; }
                }
                export function returnsSuccess(run: () => { ok: boolean }) {
                    try { return run(); } catch { return { ok: false, ...{ ok: true } }; }
                }
                export function optionalStorage(read: () => string) {
                    try { return read(); } catch { return null; }
                }
                export function assertsPayload(text: string) {
                    return JSON.parse(text) as { name: string };
                }
                export function narrowsPayload(text: string) {
                    const raw: unknown = JSON.parse(text);
                    if (typeof raw === 'string') { return raw; }
                    return null;
                }
                export function copiesWithoutChange(record: { name: string }) {
                    return { ...record };
                }
                export function copiesWithChange(record: { name: string }) {
                    return { ...record, name: 'new' };
                }
            `
            );
            writeFileSync(
                unit,
                `
                import { expect, it, vi } from 'vitest';
                it('keeps malformed assertions red', () => {
                    expect(true).toBeDefined;
                });
                it('keeps floating assertion failures red', () => {
                    expect(Promise.resolve(true)).resolves.toBe(true);
                });
                it('keeps conditional assertions red', () => {
                    if (Math.random() > 0.5) { expect(true).toBe(true); }
                });
                it('accepts capture before progressing fake timers', async () => {
                    const task = Promise.resolve(true);
                    const assertion = expect(task, 'context').resolves.toBe(true);
                    await vi.advanceTimersByTimeAsync(10);
                    await assertion;
                });
                it('accepts an awaited assertion through erased TypeScript wrappers', async () => {
                    await (expect(Promise.resolve(true)).resolves.toBe(true) satisfies Promise<unknown>);
                });
                it('refuses a caught assertion failure', async () => {
                    try {
                        await expect(Promise.resolve(1)).resolves.toBe(2);
                    } catch (error) {
                        console.error(error);
                    }
                });
                it('accepts a caught and rethrown assertion failure', async () => {
                    try {
                        await expect(Promise.resolve(true)).resolves.toBe(true);
                    } catch (error) {
                        console.error(error);
                        throw error;
                    }
                });
                it('accepts assertion failure with internally handled cleanup', async () => {
                    try {
                        await expect(Promise.resolve(true)).resolves.toBe(true);
                    } finally {
                        try {
                            throw new Error('cleanup');
                        } catch (error) {
                            console.error(error);
                        }
                    }
                });
                it.each([1, 2])('accepts an expectation per case', (value) => {
                    const observed = value > 1 ? 2 : 1;
                    expect(observed).toBe(value);
                });
                it('refuses a fixed synchronization delay', async () => {
                    await new Promise<void>((complete) => setTimeout(complete, 10));
                    expect(true).toBe(true);
                });
            `
            );
            writeFileSync(
                browser,
                `
                import { test as scenario, expect } from '../e2eTest';
                scenario('required entry', async ({ page }) => {
                    const entry = page.getByRole('button');
                    if (await entry.isVisible().catch(() => false)) {
                        await expect(entry).toBeVisible();
                    }
                });
                scenario('required step entry', async ({ page }) => {
                    const entry = page.getByRole('button');
                    if (await entry.isVisible()) {
                        await scenario.step('mandatory', async () => {
                            await expect(entry).toBeVisible();
                        });
                    }
                });
                scenario('silent absent branch', async ({ page }) => {
                    const entry = page.getByRole('button');
                    if (await entry.isVisible()) {
                        await expect(entry).toBeVisible();
                    } else {
                        console.log('missing');
                    }
                });
                scenario('asserted absent branch', async ({ page }) => {
                    const entry = page.getByRole('button');
                    if (await entry.isVisible()) {
                        await expect(entry).toBeVisible();
                    } else {
                        await expect(page.getByRole('alert')).toBeVisible();
                    }
                });
                scenario('required entry inside a nested branch', async ({ page }) => {
                    const entry = page.getByRole('button');
                    if (page) {
                        if (await entry.isVisible()) {
                            await expect(entry).toBeVisible();
                        }
                    }
                });
                scenario('required guard inside a wrapped step', async ({ page }) => {
                    const entry = page.getByRole('button');
                    await (scenario.step('mandatory', async () => {
                        if (await entry.isVisible()) {
                            await expect(entry).toBeVisible();
                        }
                    }) satisfies Promise<unknown>);
                });
                scenario('nested branch with an unconditional assertion', async ({ page }) => {
                    const entry = page.getByRole('button');
                    if (page) {
                        if (!(await entry.isVisible())) { await page.reload(); }
                        await expect(entry).toBeVisible();
                    }
                });
                scenario('nested branch fails when the required entry is missing', async ({ page }) => {
                    const entry = page.getByRole('button');
                    if (page) {
                        if (await entry.isVisible()) {
                            await expect(entry).toBeVisible();
                        } else {
                            throw new Error('missing required entry');
                        }
                    }
                });
                scenario('required wrapped step entry', async ({ page }) => {
                    const entry = page.getByRole('button');
                    if (await entry.isVisible()) {
                        await (scenario.step('mandatory', async () => {
                            await expect(entry).toBeVisible();
                        }) satisfies Promise<unknown>);
                    }
                });
                scenario('conditionally retry', async ({ page }) => {
                    const entry = page.getByRole('button');
                    if (!(await entry.isVisible())) { await page.reload(); }
                    await (scenario.step('mandatory', async () => { await expect(entry).toBeVisible(); }) satisfies Promise<unknown>);
                    // oxlint-disable-next-line sourdaw-craft/no-fixed-test-sleep -- Observe a real absence window.
                    await page.waitForTimeout(25);
                });
                scenario('negative immutable guard skips a required entry', async ({ page }) => {
                    const entry = page.getByRole('button');
                    const missing = !(await entry.isVisible());
                    if (missing) { return; } // immutable missing guard skips the assertion
                    await expect(entry).toBeVisible();
                });
                scenario('negative immutable guard retries before an unconditional assertion', async ({ page }) => {
                    const entry = page.getByRole('button');
                    const missing = !(await entry.isVisible());
                    if (missing) { await page.reload(); }
                    await expect(entry).toBeVisible();
                });
                scenario('conditional observer before the required entry', async ({ page }) => {
                    if (process.env.CHECK_READY) { await expect(page.getByRole('status')).toBeVisible(); }
                    const entry = page.getByRole('button');
                    if (await entry.isVisible()) { // earlier observer can be skipped
                        await expect(entry).toBeVisible();
                    }
                });
                scenario('conditional observer after the required entry', async ({ page }) => {
                    const entry = page.getByRole('button');
                    if (await entry.isVisible()) { // later observer can be skipped
                        await expect(entry).toBeVisible();
                    }
                    if (process.env.CHECK_READY) { await expect(page.getByRole('status')).toBeVisible(); }
                });
                scenario('observers in both branches', async ({ page }) => {
                    const entry = page.getByRole('button');
                    if (await entry.isVisible()) { await expect(entry).toBeVisible(); }
                    if (process.env.CHECK_READY) {
                        await expect(page.getByRole('status')).toBeVisible();
                    } else {
                        await expect(page.getByRole('alert')).toBeVisible();
                    }
                });
                scenario('unconditional observer with cleanup before the guard', async ({ page }) => {
                    const entry = page.getByRole('button');
                    try {
                        await expect(page.getByRole('status')).toBeVisible();
                    } finally {
                        console.log('finished observing readiness');
                    }
                    if (await entry.isVisible()) { await expect(entry).toBeVisible(); }
                });
                scenario('unconditional observer with cleanup after the guard', async ({ page }) => {
                    const entry = page.getByRole('button');
                    if (await entry.isVisible()) { await expect(entry).toBeVisible(); }
                    try {
                        await expect(page.getByRole('status')).toBeVisible();
                    } finally {
                        console.log('finished observing readiness');
                    }
                });
                scenario('an unconditional observer rethrows failures', async ({ page }) => {
                    const entry = page.getByRole('button');
                    if (await entry.isVisible()) { await expect(entry).toBeVisible(); }
                    try {
                        await expect(page.getByRole('status')).toBeVisible();
                    } catch (error) {
                        console.error(error);
                        throw error;
                    }
                });
            `
            );
            writeFileSync(
                unitHelper,
                `export const pause = (ms: number) => new Promise<void>((complete) => setTimeout(complete, ms));\n` +
                    `export function deadline<T>(work: Promise<T>) {\n` +
                    '    return Promise.race([work, new Promise((_, reject) => setTimeout(reject, 50))]);\n' +
                    '}\n'
            );
            writeFileSync(
                sourceHelper,
                "import { setTimeout as timer } from 'node:timers/promises';\n" +
                    'export function pause(ms: number) { return timer(ms); }\n'
            );
            const argv = buildQualityLintArgv([runTime, unit, browser, unitHelper, sourceHelper]).slice(2);
            const { result, failureMessage } = expectSpawn(resolve(root, 'node_modules/.bin/oxlint'), argv, 60_000, 1);
            const report = parseQualityReport(result.stdout, root);
            expect(report.fileCount).toBe(5);
            const diagnosticLines = (file: string, rule: string) => {
                const lines = readFileSync(file, 'utf8').split('\n');
                return report.diagnostics
                    .filter((entry) => basename(entry.file) === basename(file) && entry.rule === rule)
                    .map(({ line }) => (line === undefined ? undefined : lines[line - 1]?.trim()));
            };
            expect(diagnosticLines(runTime, 'sourdaw-craft/no-failed-operation-success')).toEqual(
                expect.arrayContaining(['try { return run(); } catch { return { ok: false, ...{ ok: true } }; }'])
            );
            expect(diagnosticLines(runTime, 'sourdaw-craft/no-silent-catch')).toEqual(
                expect.arrayContaining([
                    'void promise.catch(() => {}); // original promise is discarded',
                    'void promise.catch(() => {}); // awaited rejection is handled locally',
                    'void promise.catch(() => {}); // another rejection prevents the return',
                    'void promise.catch(() => {}); // another rejection skips the later return',
                ])
            );
            expect(diagnosticLines(browser, 'sourdaw-craft/no-conditional-playwright-admission')).toEqual(
                expect.arrayContaining([
                    'if (await entry.isVisible()) { // earlier observer can be skipped',
                    'if (await entry.isVisible()) { // later observer can be skipped',
                    'if (missing) { return; } // immutable missing guard skips the assertion',
                ])
            );
            expect(
                report.diagnostics.map(({ file, rule }) => [basename(file), rule]).toSorted(),
                failureMessage
            ).toEqual(
                [
                    ['browser.spec.ts', 'sourdaw-craft/no-conditional-playwright-admission'],
                    ['browser.spec.ts', 'sourdaw-craft/no-conditional-playwright-admission'],
                    ['browser.spec.ts', 'sourdaw-craft/no-conditional-playwright-admission'],
                    ['browser.spec.ts', 'sourdaw-craft/no-conditional-playwright-admission'],
                    ['browser.spec.ts', 'sourdaw-craft/no-conditional-playwright-admission'],
                    ['browser.spec.ts', 'sourdaw-craft/no-conditional-playwright-admission'],
                    ['browser.spec.ts', 'sourdaw-craft/no-conditional-playwright-admission'],
                    ['browser.spec.ts', 'sourdaw-craft/no-conditional-playwright-admission'],
                    ['browser.spec.ts', 'sourdaw-craft/no-conditional-playwright-admission'],
                    ['sourceHelper.ts', 'sourdaw-craft/no-fixed-test-sleep'],
                    ['typed.ts', 'sourdaw-craft/no-external-data-assertion'],
                    ['typed.ts', 'sourdaw-craft/no-failed-operation-success'],
                    ['typed.ts', 'sourdaw-craft/no-failed-operation-success'],
                    ['typed.ts', 'sourdaw-craft/no-silent-catch'],
                    ['typed.ts', 'sourdaw-craft/no-silent-catch'],
                    ['typed.ts', 'sourdaw-craft/no-silent-catch'],
                    ['typed.ts', 'sourdaw-craft/no-silent-catch'],
                    ['typed.ts', 'sourdaw-craft/no-silent-catch'],
                    ['typed.ts', 'sourdaw-craft/no-useless-clone-spread'],
                    ['typed.ts', 'typescript/switch-exhaustiveness-check'],
                    ['unit.spec.ts', 'sourdaw-craft/no-fixed-test-sleep'],
                    ['unit.spec.ts', 'sourdaw-craft/no-invalid-vitest-expect'],
                    ['unit.spec.ts', 'sourdaw-craft/no-invalid-vitest-expect'],
                    ['unit.spec.ts', 'sourdaw-craft/no-invalid-vitest-expect'],
                    ['unit.spec.ts', 'vitest/no-conditional-expect'],
                    ['unitHelper.ts', 'sourdaw-craft/no-fixed-test-sleep'],
                ].toSorted()
            );
        } finally {
            rmSync(scripts, { recursive: true, force: true });
            rmSync(e2e, { recursive: true, force: true });
            rmSync(source, { recursive: true, force: true });
        }
    }, 75_000);

    it('enforces the pilot rules on product code and Vitest cases at their exact boundaries', () => {
        const source = mkdtempSync(join(root, 'src/lint-craft-probe-'));
        const e2e = mkdtempSync(join(root, 'tests/e2e/lint-craft-probe-'));
        try {
            const product = join(source, 'product.tsx');
            const unit = join(source, 'unit.spec.ts');
            const helper = join(source, 'testing/helpers.ts');
            const excluded = join(source, 'browser.e2e.spec.ts');
            const browser = join(e2e, 'browser.spec.ts');
            mkdirSync(join(source, 'testing'));
            isolateTypeScriptProject(source, 'tsconfig.json', [
                'product.tsx',
                'unit.spec.ts',
                'testing/helpers.ts',
                'browser.e2e.spec.ts',
            ]);
            isolateTypeScriptProject(e2e, 'tests/tsconfig.json', ['browser.spec.ts']);
            const decisions = (count: number) => 'if (value) { value -= 1; }\n'.repeat(count);
            writeFileSync(
                product,
                `
import { type HostFlags } from './testing/helpers';
export function flags(enabled: boolean, flush = false) { return enabled || flush; }
export function optionalFlags(enabled: boolean, flush?: boolean) { return enabled || flush; }
export function flag(enabled: boolean) { return enabled; }
export function optionFlags({ enabled, flush }: { enabled: boolean; flush: boolean }) { return enabled || flush; }
export const hostFlags: HostFlags = (enabled: boolean, flush: boolean) => enabled || flush;
type Callback = (enabled: boolean, flush: boolean) => boolean;
declare function subscribe(callback: Callback): void;
subscribe((enabled: boolean, flush: boolean) => enabled || flush);
export function arity(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }
export function four(a: number, b: number, c: number, d: number) { return a + b + c + d; }
// oxlint-disable-next-line max-params -- The host invokes the callback with five positional fields.
export function hostCallback(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }
export function assertion(value?: number) { return value!; }
export function narrowed(value?: number) { if (value === undefined) { return 0; } return value; }
export function redundantGeneric<Value>(value: Value): string { return String(value); }
export function identity<Value>(value: Value): Value { return value; }
export function branches(value: number) { ${decisions(12)} }
export function twelve(value: number) { ${decisions(11)} }
export function nesting(value: number) { if (value) { if (value) { if (value) { if (value) { if (value) { return value; } } } } } }
export function eighty(value: number) {
${'value += 1;\n\n// Count only the expression.\n'.repeat(77)}return value;
}
export const longIife = (() => {
let value = 0;
${'value += 1;\n'.repeat(78)}return value;
})();
function step(value: number) { return value + 1; }
declare function defer(callback: () => number): number;
export function heavy(enabled: boolean): number { return enabled ? step(step(step(1))) : step(0); }
export function mixed(enabled: boolean, current: number) { return enabled ? ++current : 0; }
export function deferred(enabled: boolean) { return enabled ? defer(() => step(step(step(1)))) : 0; }
export function simple(enabled: boolean, fixed: string) { return enabled ? String(Number(fixed)) : fixed; }
export function label(enabled: boolean) { return enabled ? <span>on</span> : <span>off</span>; }
export function multilineLabel(enabled: boolean) {
    return enabled
        ? <span>on</span>
        : <span>off</span>;
}
export function multiline(enabled: boolean): number {
    return enabled // Multiline calls still belong to the original rule.
        ? step(step(step(1)))
        : step(0);
}
`
            );
            writeFileSync(
                unit,
                `
import { assert, assertType, expect, expectTypeOf, it, test } from 'vitest';
function observe() { return true; }
it('matchers', () => { expect(observe()).toBe(true); });
test('assert', () => { assert(observe()); });
it('type matcher', () => { expectTypeOf(observe()).toEqualTypeOf<boolean>(); });
test('type assertion', () => { assertType<boolean>(observe()); });
it('assertion-free', () => { observe(); });
export function testHelper(a: number, b: number, c: number, d: number, e?: number) { return a + b + c + d + e!; }
`
            );
            writeFileSync(
                helper,
                `
export type HostFlags = (enabled: boolean, flush: boolean) => boolean;
export function helper(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }
`
            );
            writeFileSync(excluded, "import { it } from 'vitest';\nit('outside the pilot', () => {});\n");
            writeFileSync(
                browser,
                "import { test } from '@playwright/test';\ntest('browser scope', async () => {});\n"
            );

            const argv = buildQualityLintArgv([product, unit, helper, excluded, browser]).slice(2);
            const { result } = expectSpawn(resolve(root, 'node_modules/.bin/oxlint'), argv, 60_000, 1);
            const report = parseQualityReport(result.stdout, root);
            expect(report.fileCount).toBe(5);
            const productLines = readFileSync(product, 'utf8').split('\n');
            const cases = [
                ['eslint/complexity', 'export function branches('],
                ['eslint/max-depth', 'export function nesting('],
                ['eslint/max-lines-per-function', 'export const longIife'],
                ['eslint/max-params', 'export function arity('],
                ['sourdaw-craft/no-complex-ternary-branch', 'export function heavy('],
                ['sourdaw-craft/no-complex-ternary-branch', 'export function mixed('],
                ['sourdaw-craft/no-control-flow-ternary', '    return enabled // Multiline'],
                ['sourdaw-craft/no-positional-boolean-flags', 'export function flags('],
                ['sourdaw-craft/no-positional-boolean-flags', 'export function optionalFlags('],
                ['typescript/no-non-null-assertion', 'export function assertion('],
                ['typescript/no-unnecessary-type-parameters', 'export function redundantGeneric<'],
            ] as const;
            const expected = cases.map(([rule, prefix]) => [
                'product.tsx',
                rule,
                productLines.findIndex((line) => line.startsWith(prefix)) + 1,
            ]);
            expected.push(['unit.spec.ts', 'vitest/expect-expect', 8]);
            expect(report.diagnostics.map(({ file, rule, line }) => [basename(file), rule, line]).toSorted()).toEqual(
                expected.toSorted()
            );
        } finally {
            rmSync(source, { recursive: true, force: true });
            rmSync(e2e, { recursive: true, force: true });
        }
    }, 75_000);

    it('rejects unsafe assertions only in the configured product scope', () => {
        const command = mkdtempSync(join(root, 'src/modules/CommandInterface/useCases/lint-unsafe-assertion-'));
        const shell = mkdtempSync(join(root, 'src/modules/WorkspaceShell/presentations/views/lint-unsafe-assertion-'));
        const otherSource = mkdtempSync(join(root, 'src/modules/WorkspaceShell/presentations/lint-unsafe-assertion-'));
        const tuner = mkdtempSync(join(root, 'src/modules/Tuner/lint-unsafe-assertion-'));
        const shellUseCases = mkdtempSync(join(root, 'src/modules/WorkspaceShell/useCases/lint-unsafe-assertion-'));
        const sharedUi = mkdtempSync(join(root, 'src/components/ui/lint-unsafe-assertion-'));
        const scripts = mkdtempSync(join(root, 'scripts/lint-unsafe-assertion-'));
        const directories = [command, shell, otherSource, tuner, shellUseCases, sharedUi, scripts];
        const narrow = 'export function narrow(value: string | number) { return value as string; }';
        const fixtures = [
            [command, 'product.ts', narrow],
            [shell, 'product.tsx', narrow],
            [tuner, 'product.ts', narrow],
            [shellUseCases, 'product.ts', narrow],
            [sharedUi, 'product.tsx', narrow],
            [tuner, 'testing/helper.ts', narrow],
            [sharedUi, 'guarded.tsx', "export const mode = 'draw' satisfies string;"],
            [
                shell,
                'guarded.tsx',
                `
import { type DragEvent } from 'react';
export function guarded(value: string | number) {
    if (typeof value === 'string') { return value; }
    return String(value);
}
export function widen(value: string) { return value as string | number; }
export const options = { mode: 'draw' } as const satisfies { mode: string };
export function stayedInside(event: DragEvent<HTMLDivElement>) {
    return event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget);
}
`,
            ],
            [command, 'unit.spec.ts', narrow],
            [command, 'fixture.mock.tsx', narrow],
            [command, 'setupTests.ts', narrow],
            [command, '__tests__/helper.ts', narrow],
            [command, 'testing/helper.ts', narrow],
            [otherSource, 'other.tsx', narrow],
            [scripts, 'script.ts', narrow],
        ] as const;
        try {
            const targets = fixtures.map(([directory, file, content]) => {
                const target = join(directory, file);
                if (file.includes('/')) {
                    mkdirSync(resolve(target, '..'), { recursive: true });
                }
                writeFileSync(target, `${content}\n`);
                return target;
            });
            for (const directory of directories) {
                const files = fixtures.filter(([dir]) => dir === directory).map(([, file]) => file);
                isolateTypeScriptProject(
                    directory,
                    directory === scripts ? 'scripts/tsconfig.json' : 'tsconfig.json',
                    files
                );
            }
            const { result, failureMessage } = runSpawn(
                resolve(root, 'node_modules/.bin/oxlint'),
                buildQualityLintArgv(targets).slice(2),
                60_000
            );
            expect(result.error, failureMessage).toBeUndefined();
            const report = parseQualityReport(result.stdout, root);
            const rule = 'typescript/no-unsafe-type-assertion';
            const unsafeTargets = [
                join(command, 'product.ts'),
                join(shell, 'product.tsx'),
                join(tuner, 'product.ts'),
                join(shellUseCases, 'product.ts'),
                join(sharedUi, 'product.tsx'),
            ].map((path) => relative(root, path).replaceAll('\\', '/'));
            expect(report.fileCount, failureMessage).toBe(targets.length);
            expect(
                report.diagnostics.map(({ file, rule, line }) => [file, rule, line]).toSorted(),
                failureMessage
            ).toEqual(unsafeTargets.map((path) => [path, rule, 1]).toSorted());
            expect(result.status, failureMessage).toBe(1);
            const unseeded = reconcileQualityBudget(report, new Map(), targets, root);
            expect(unseeded.failed).toBe(true);
            const column = narrow.indexOf('value as string') + 1;
            expect(unseeded.diagnostics.toSorted()).toEqual(
                unsafeTargets
                    .map(
                        (path) =>
                            `${path}:1:${column}: error (${rule}): Unsafe type assertion: type 'string' is more narrow than the original type.`
                    )
                    .toSorted()
            );
            const budget = new Map(unsafeTargets.map((path) => [path, new Map([[rule, 1]])]));
            expect(reconcileQualityBudget(report, budget, targets, root)).toEqual({
                diagnostics: [],
                failed: false,
                hadErrors: true,
            });
        } finally {
            for (const directory of directories) {
                rmSync(directory, { recursive: true, force: true });
            }
        }
    }, 75_000);

    it('keeps necessary branches and reports only an else after an unconditional return', () => {
        const directory = mkdtempSync(join(root, 'scripts/lint-early-returns-'));
        try {
            const target = join(directory, 'returns.ts');
            isolateTypeScriptProject(directory, 'scripts/tsconfig.json', ['returns.ts']);
            writeFileSync(
                target,
                `export function redundant(enabled: boolean): number {
    if (enabled) {
        return 1;
    } else {
        return 2;
    }
}

export function fallthrough(enabled: boolean, steps: string[]): number {
    if (enabled) {
        steps.push('enabled');
    } else {
        return 2;
    }
    return 3;
}

export function chain(value: number): number {
    if (value > 0) {
        return 1;
    } else if (value === 0) {
        return 2;
    }
    return 3;
}

export function guard(enabled: boolean): number {
    if (enabled) {
        return 1;
    }
    return 2;
}
`
            );
            const { result } = expectSpawn('pnpm', buildQualityLintArgv([target]), 60_000, 1);
            const report = parseQualityReport(result.stdout, root);
            expect(report.fileCount).toBe(1);
            expect(report.diagnostics.map(({ rule, line, column }) => [rule, line, column])).toEqual([
                ['eslint/no-else-return', 3, 9],
            ]);
            const budget = reconcileQualityBudget(report, new Map(), [target], root);
            expect(budget.failed).toBe(true);
            expect(budget.diagnostics).toEqual([
                expect.stringContaining(':3:9: error (eslint/no-else-return): Unnecessary `else` after `return`.'),
            ]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 75_000);

    it('applies the native ternary fix to only the selected file and preserves its effects', () => {
        const scripts = mkdtempSync(join(root, 'scripts/lint-quality-fix-'));
        try {
            const target = join(scripts, 'target.ts');
            const neighbor = join(scripts, 'neighbor.ts');
            const ledgerPath = join(root, QUALITY_BUDGET);
            const ledger = readFileSync(ledgerPath);
            const ternary = "check() ? start('stärt') : await stop();";
            const manual = 'check() ? /* keep this note */ start() : stop();';
            const source = `
const effects = [];
async function run(choice, fail) {
    function check() { effects.push('prüfen'); return choice; }
    function start(label) { effects.push(label); }
    async function stop() {
        effects.push('stop');
        await Promise.resolve();
        effects.push('resumed');
        if (fail) throw new Error('failed');
    }
    ${ternary}
    effects.push('after');
}
function leaveForManualReview() {
    ${manual}
}
await run(true, false);
await run(false, false);
try { await run(false, true); } catch (error) { effects.push(error.message); }
console.log(JSON.stringify(effects));
`;
            writeFileSync(target, source);
            writeFileSync(neighbor, source);
            const runFixture = (code: string) => {
                const { result } = expectSpawn(process.execPath, ['--input-type=module', '--eval', code], 10_000, 0);
                return JSON.parse(result.stdout);
            };
            const fixTarget = () => {
                const { result } = expectSpawn(
                    'pnpm',
                    [
                        'exec',
                        'oxlint',
                        '--config',
                        ternaryFixConfig,
                        '--disable-nested-config',
                        '--threads=2',
                        '--fix',
                        '--format=json',
                        target,
                    ],
                    60_000,
                    1
                );
                const report = parseQualityReport(result.stdout, root);
                expect(report.fileCount).toBe(1);
                expect(report.diagnostics.map((diagnostic) => diagnostic.rule)).toEqual([
                    'sourdaw-craft/no-control-flow-ternary',
                ]);
            };

            const before = runFixture(source);
            expect(before).toEqual([
                'prüfen',
                'stärt',
                'after',
                'prüfen',
                'stop',
                'resumed',
                'after',
                'prüfen',
                'stop',
                'resumed',
                'failed',
            ]);
            fixTarget();
            const fixed = readFileSync(target, 'utf8');
            expect(fixed).toBe(source.replace(ternary, "if (check()) { (start('stärt')); } else { (await stop()); }"));
            expect(runFixture(fixed)).toEqual(before);
            fixTarget();
            expect(readFileSync(target, 'utf8')).toBe(fixed);
            expect(readFileSync(neighbor, 'utf8')).toBe(source);
            expect(readFileSync(ledgerPath)).toEqual(ledger);
        } finally {
            rmSync(scripts, { recursive: true, force: true });
        }
    }, 135_000);

    it('keeps the focused branch and redundant assertion fixes stable through formatting and compilation', () => {
        const directory = mkdtempSync(join(root, 'src/lint-craft-fix-'));
        try {
            const target = join(directory, 'target.ts');
            const neighbor = join(directory, 'neighbor.ts');
            const ledgerPath = join(root, QUALITY_BUDGET);
            const ledger = readFileSync(ledgerPath);
            const eligible =
                "    return check(choice) ? step(step(step(0, 'inner'), 'middle'), 'outer') : step(9, 'else');";
            const source = `const effects: string[] = [];

function step(value: number, label = 'step') {
    effects.push(label);
    return value + 1;
}

function check(choice: boolean) {
    effects.push('check');
    return choice;
}

export function select(choice: boolean): number {
${eligible}
}

export function redundant(value: number) {
    return value!;
}

export function required(value?: number): number {
    return value!;
}

export function inferred(choice: boolean) {
    return choice ? step(step(step(1))) : step(2);
}

export function wrapped(choice: boolean): number {
    return (choice ? step(step(step(3))) : step(4)) satisfies number;
}

function verify(value: unknown): asserts value is string {
    if (typeof value !== 'string') {
        throw new Error('not a string');
    }
}

export function asserted(choice: boolean, value: unknown) {
    choice ? verify(value) : verify(value);
    return value;
}

export const boxed = [new Boolean(false), new String('track'), new Number(0)];
const output = [select(true), select(false), redundant(3), required(4), asserted(false, 'a'), effects];
console.log(JSON.stringify([Boolean(boxed[0]), ...output]));
`;
            isolateTypeScriptProject(directory, 'tsconfig.app.json', ['target.ts', 'neighbor.ts']);
            writeFileSync(target, source);
            writeFileSync(neighbor, source);

            const execute = (command: string, args: string[], status = 0) => {
                const { result } = expectSpawn(command, args, 60_000, status);
                return result.stdout;
            };
            const declaration = () => {
                execute(resolve(root, 'node_modules/.bin/tsc'), [
                    '--ignoreConfig',
                    '--strict',
                    '--skipLibCheck',
                    '--target',
                    'ESNext',
                    '--module',
                    'nodenext',
                    '--declaration',
                    '--emitDeclarationOnly',
                    '--outDir',
                    directory,
                    target,
                ]);
                return readFileSync(join(directory, 'target.d.ts'), 'utf8');
            };

            const runtime = execute(process.execPath, [target]);
            expect(JSON.parse(runtime)).toEqual([
                true,
                3,
                10,
                3,
                4,
                'a',
                ['check', 'inner', 'middle', 'outer', 'check', 'else'],
            ]);
            const types = declaration();
            expect(types).toContain('export declare function asserted(choice: boolean, value: unknown): unknown;');

            const oxlint = resolve(root, 'node_modules/.bin/oxlint');
            const productionFix = () =>
                execute(oxlint, [
                    '--config=.oxlintrc.json',
                    '--disable-nested-config',
                    '--threads=2',
                    '--format=json',
                    '--fix',
                    '--allow=all',
                    '--deny=typescript/no-unnecessary-type-assertion',
                    target,
                ]);
            const qualityFix = () => {
                const report = parseQualityReport(
                    execute(
                        oxlint,
                        [
                            `--config=${ternaryFixConfig}`,
                            '--disable-nested-config',
                            '--threads=2',
                            '--format=json',
                            '--fix',
                            target,
                        ],
                        1
                    ),
                    root
                );
                expect(report.fileCount).toBe(1);
                expect(report.diagnostics.map(({ rule }) => rule).sort()).toEqual([
                    'sourdaw-craft/no-complex-ternary-branch',
                    'sourdaw-craft/no-complex-ternary-branch',
                    'sourdaw-craft/no-control-flow-ternary',
                ]);
            };
            const format = () => execute(resolve(root, 'node_modules/.bin/prettier'), ['--write', target]);
            productionFix();
            const stockFixed = source.replace('    return value!;', '    return value;');
            expect(readFileSync(target, 'utf8')).toBe(stockFixed);
            qualityFix();
            expect(readFileSync(target, 'utf8')).toBe(
                stockFixed.replace(
                    eligible,
                    "    if (check(choice)) { return (step(step(step(0, 'inner'), 'middle'), 'outer')); } return (step(9, 'else'));"
                )
            );
            format();
            const fixed = stockFixed.replace(
                eligible,
                `    if (check(choice)) {
        return step(step(step(0, 'inner'), 'middle'), 'outer');
    }
    return step(9, 'else');`
            );
            expect(readFileSync(target, 'utf8')).toBe(fixed);
            expect(execute(process.execPath, [target])).toBe(runtime);
            expect(declaration()).toBe(types);
            productionFix();
            qualityFix();
            format();
            expect(readFileSync(target, 'utf8')).toBe(fixed);
            expect(readFileSync(neighbor, 'utf8')).toBe(source);
            expect(readFileSync(ledgerPath)).toEqual(ledger);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 135_000);

    it('keeps the final bytes and the ledger stable across real focused check and fix', () => {
        const e2e = mkdtempSync(join(root, 'tests/e2e/lint-quality-run-'));
        try {
            const fixture = join(e2e, 'quietWindow.spec.ts');
            isolateTypeScriptProject(e2e, 'tests/tsconfig.json', ['quietWindow.spec.ts']);
            const ledgerPath = join(root, QUALITY_BUDGET);
            const ledger = readFileSync(ledgerPath);
            const formatted = `import { expect, test } from '../e2eTest';

test('observes the whole window', async ({ page }) => {
    // eslint-disable-next-line sourdaw-craft/no-fixed-test-sleep -- Observe that no navigation occurs over time.
    await page.waitForTimeout(25);
    expect(page.url()).toBe('about:blank');
});
`;
            writeFileSync(fixture, formatted.replace("'about:blank'", '"about:blank"'));
            const runLint = (fix: boolean) => {
                const args = [resolve(root, 'scripts/runLint.ts')];
                if (fix) {
                    args.push('--fix');
                }
                args.push(fixture);
                return runSpawn(process.execPath, args, 75_000);
            };
            const fixed = runLint(true);
            expect(fixed.result.error, fixed.failureMessage).toBeUndefined();
            expect(fixed.result.status, fixed.failureMessage).toBe(0);
            expect(fixed.result.stdout).toMatch(/lint: eslint passed[^]*lint: oxlint-quality passed/);
            expect(readFileSync(fixture, 'utf8')).toBe(formatted);
            const checked = runLint(false);
            expect(checked.result.error, checked.failureMessage).toBeUndefined();
            expect(checked.result.status, checked.failureMessage).toBe(0);
            expect(checked.result.stdout).toContain('lint: oxlint-quality passed');
            expect(readFileSync(ledgerPath)).toEqual(ledger);

            writeFileSync(fixture, formatted.replace('sourdaw-craft/no-fixed-test-sleep', 'sourdaw-craft/not-a-rule'));
            const unknown = runLint(false);
            expect(unknown.result.error, unknown.failureMessage).toBeUndefined();
            expect(unknown.result.status, unknown.failureMessage).toBe(1);
            expect(unknown.result.stdout + unknown.result.stderr, unknown.failureMessage).toContain(
                'sourdaw-craft/not-a-rule'
            );
            expect(readFileSync(ledgerPath)).toEqual(ledger);
        } finally {
            rmSync(e2e, { recursive: true, force: true });
        }
    }, 225_000);
});

describe('spawn failure diagnostics', () => {
    it('retains timeout error code, elapsed time, status, signal, and partial output', () => {
        const stdoutMarker = 'PARTIAL_STDOUT_MARKER_7373';
        const stderrMarker = 'PARTIAL_STDERR_MARKER_7373';
        const { result, elapsedMs, failureMessage } = runSpawn(
            process.execPath,
            [
                '--eval',
                `process.stdout.write(${JSON.stringify(stdoutMarker)}); process.stderr.write(${JSON.stringify(stderrMarker)}); setTimeout(() => {}, 5000);`,
            ],
            250
        );

        expect(result.error).toBeDefined();
        expect(result.error !== undefined && 'code' in result.error ? result.error.code : undefined).toBe('ETIMEDOUT');
        expect(elapsedMs).toBeGreaterThan(0);
        expect(failureMessage).toContain('errorCode: ETIMEDOUT');
        expect(failureMessage).toContain('elapsedMs: ');
        expect(failureMessage).toContain('status: null');
        expect(result.signal).not.toBeNull();
        expect(failureMessage).toContain(`signal: ${String(result.signal)}`);
        expect(failureMessage).toContain(stdoutMarker);
        expect(failureMessage).toContain(stderrMarker);
    });

    it('retains exit status, elapsed time, stdout, and stderr on unexpected exit', () => {
        const stdoutMarker = 'EXIT_STDOUT_MARKER_7373';
        const stderrMarker = 'EXIT_STDERR_MARKER_7373';
        const { result, elapsedMs, failureMessage } = runSpawn(
            process.execPath,
            [
                '--eval',
                `process.stdout.write(${JSON.stringify(stdoutMarker)}); process.stderr.write(${JSON.stringify(stderrMarker)}); process.exit(42);`,
            ],
            5_000
        );

        expect(result.error).toBeUndefined();
        expect(result.status).toBe(42);
        expect(elapsedMs).toBeGreaterThan(0);
        expect(failureMessage).toContain('status: 42');
        expect(failureMessage).toContain('elapsedMs: ');
        expect(failureMessage).toContain(stdoutMarker);
        expect(failureMessage).toContain(stderrMarker);
    });
});
