#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { matchesGlob, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parseQualityReport, QUALITY_CONFIG, readQualityBudget, reconcileQualityBudget } from './lintQualityBudget.ts';
import { FULL_ESLINT_PASS_TARGETS, FULL_ESLINT_TARGETS, FULL_OXLINT_TARGETS } from './lintTargets.ts';

export { FULL_ESLINT_TARGETS, FULL_OXLINT_TARGETS };

type Options = {
    files: string[];
    fix: boolean;
    full: boolean;
};

export function parseArgs(args: string[]): Options {
    const files: string[] = [];
    let fix = false;
    let full = false;
    for (const argument of args) {
        if (argument === '--') {
            continue;
        }
        if (argument === '--fix') {
            fix = true;
            continue;
        }
        if (argument === '--full') {
            full = true;
            continue;
        }
        if (argument.startsWith('-')) {
            throw new Error(`unknown option: ${argument}`);
        }
        files.push(argument);
    }
    if (full && files.length > 0) {
        throw new Error('--full does not accept file targets');
    }
    if (!full && files.length === 0) {
        throw new Error('file target required; use lint:full for the repository');
    }
    if (fix && full) {
        throw new Error('full-tree automatic lint fixes are forbidden');
    }
    return { files, fix, full };
}

const ESLINT_HEAP_MIB = 8_192;
const HEAP_FLAG = /--max[-_]old[-_]space[-_]size(?:=|\s+)(\d+)/;
const PEAK_HEAP_PRELOAD = pathToFileURL(resolve(import.meta.dirname, 'lint/reportPeakHeap.mjs')).href;

/**
 * A cold `--cache` eslint run holds the whole type-aware program in one process
 * and needs more heap than Node's default gives it on a small machine, so the
 * run aborts with an OOM mark-compact failure instead of reporting lint results
 * — a crash a caller tells from a pass only by reading the output.
 * A single-process full lint (SOURDAW_LINT_CONCURRENCY=off) exhausted the
 * previous 6144 MiB ceiling in CI (job 156971988586), so the default ceiling
 * is 8192 MiB (#8927). That ran out too, because TypeScript kept every linted
 * file's token lists alive in the shared typed program (#9031);
 * `scripts/lint/releasingTypeScriptParser.mjs` releases them.
 *
 * An ancestor that already set `--max-old-space-size` is obeyed rather than
 * overridden. `pnpm guard` is such an ancestor, and V8 honours the last
 * occurrence of a repeated flag, so appending a larger one would silently
 * defeat exactly the ceiling the guard exists to impose. A run that needs more
 * heap than the guard allows has to say so through the guard, not around it —
 * today it cannot, which is #2678, and until that lands this command does not
 * complete under the guard from a cold cache.
 */
export function eslintEnvironment(source: NodeJS.ProcessEnv, fix = false): NodeJS.ProcessEnv {
    const current = source.NODE_OPTIONS ?? '';
    const heap = HEAP_FLAG.test(current) ? [] : [`--max-old-space-size=${ESLINT_HEAP_MIB}`];
    const nodeOptions = [current, ...heap, `--import=${PEAK_HEAP_PRELOAD}`].join(' ').trim();
    return { ...source, SOURDAW_LINT_COFIX: fix ? '1' : '0', NODE_OPTIONS: nodeOptions };
}

/**
 * Both linters run single-file-at-a-time by default here, and that default is
 * an agent-session ceiling rather than a property of the work: a lane shares
 * its machine with every other lane and with the resource guard's reservations.
 * CI has neither constraint, and the eslint leg is the longest single check in
 * the fast lane, so it is the one worth giving the cores.
 *
 * `SOURDAW_LINT_CONCURRENCY` takes `off`, `auto`, or a worker count.
 */
export function lintConcurrency(source: NodeJS.ProcessEnv = process.env): string {
    return source.SOURDAW_LINT_CONCURRENCY ?? 'off';
}

export function lintThreads(source: NodeJS.ProcessEnv = process.env): string {
    return source.SOURDAW_LINT_THREADS ?? '2';
}

/**
 * Existing violations of promoted rules, counted per file and rule. Naming the file explicitly
 * makes ESLint refuse to run when it is missing instead of silently reporting no suppressions,
 * and ESLint fails a run whose linted files hold fewer violations than recorded, so the file
 * only shrinks through `--prune-suppressions`.
 */
export const ESLINT_SUPPRESSIONS_FILE = 'eslint-suppressions.json';

export function buildEslintArgv(
    options: Pick<Options, 'fix' | 'full'>,
    eslintTargets: string[],
    env: NodeJS.ProcessEnv = process.env,
    cacheGroup?: string
): string[] {
    const cacheRoot = options.fix ? 'node_modules/.cache/eslint/cofix/' : 'node_modules/.cache/eslint/check/';
    return [
        'exec',
        'eslint',
        // Fix mode loads the moved plugin overrides, whose size rules warn on the .oxlint-plugins.json
        // files under their own burn-down ratchet; check mode has no warn rules.
        ...(options.fix ? ['--quiet'] : []),
        `--concurrency=${lintConcurrency(env)}`,
        '--cache',
        '--cache-location',
        cacheGroup === undefined ? cacheRoot : `${cacheRoot}${cacheGroup}/`,
        '--cache-strategy',
        'content',
        '--suppressions-location',
        ESLINT_SUPPRESSIONS_FILE,
        ...(options.fix ? ['--fix'] : []),
        ...eslintTargets,
    ];
}

export function buildOxlintArgv(
    options: Pick<Options, 'fix'>,
    targets: string[],
    env: NodeJS.ProcessEnv = process.env
): string[] {
    return [
        'exec',
        'oxlint',
        // Focused JS tooling can be intentionally excluded from this pass
        // while remaining covered by the public plugins and ESLint.
        '--no-error-on-unmatched-pattern',
        `--threads=${lintThreads(env)}`,
        '--format=agent',
        ...(options.fix ? ['--fix'] : []),
        ...targets,
    ];
}

type SpawnOutcome = {
    error?: Error | undefined;
    signal?: NodeJS.Signals | null | undefined;
    status?: number | null | undefined;
};

export function formatSpawnOutcome(result: SpawnOutcome): string {
    const details: string[] = [];
    if (result.error !== undefined) {
        details.push(`error: ${result.error.message}`);
    }
    if (result.signal !== null && result.signal !== undefined) {
        details.push(`signal: ${result.signal} (sender unknown)`);
    }
    if (result.status !== null && result.status !== undefined) {
        details.push(`status: ${String(result.status)}`);
    } else if (result.status === null) {
        details.push('status: null');
    }
    if (details.length === 0) {
        return '';
    }
    return ` (${details.join(', ')})`;
}

export function ensureServerDependencies(
    targets: string[],
    rootDir: string = process.cwd(),
    existsSyncFn: typeof existsSync = existsSync,
    spawnSyncFn: typeof spawnSync = spawnSync
): boolean {
    if (targets.some((target) => target === 'server' || target.startsWith('server/'))) {
        const serverNodeModules = resolve(rootDir, 'server/node_modules');
        if (!existsSyncFn(serverNodeModules)) {
            const result = spawnSyncFn('npm', ['--prefix', 'server', 'ci', '--include=dev'], {
                stdio: 'inherit',
                cwd: rootDir,
            });
            if (result.error !== undefined || result.status !== 0) {
                throw new Error(`failed to install server dependencies for linting${formatSpawnOutcome(result)}`);
            }
            return true;
        }
    }
    return false;
}

function runStep(label: string, args: string[], env: NodeJS.ProcessEnv = process.env): void {
    console.log(`lint: ${label} started`);
    const started = performance.now();
    const result = spawnSync('pnpm', args, { stdio: 'inherit', env });
    const outcome = result.error === undefined && result.status === 0 ? 'passed' : 'failed';
    console.log(`lint: ${label} ${outcome} (${Math.round(performance.now() - started)} ms)`);
    if (result.error !== undefined) {
        throw new Error(`${label} failed to start${formatSpawnOutcome(result)}`);
    }
    if (result.status !== 0) {
        throw new Error(`${label} failed${formatSpawnOutcome(result)}`);
    }
}

type EslintPass = { label: string; cacheGroup: string | undefined; targets: readonly string[] };

/**
 * Every ESLint worker builds one type-aware program per tsconfig its files
 * use. The browser end-to-end and server programs are separate runs, so no
 * worker holds all of them at once and each keeps its own cache.
 */
export const FULL_ESLINT_PASSES: readonly EslintPass[] = [
    { label: 'eslint', cacheGroup: undefined, targets: FULL_ESLINT_PASS_TARGETS.general },
    {
        label: 'eslint e2e-server',
        cacheGroup: 'e2e-server',
        targets: FULL_ESLINT_PASS_TARGETS.e2eServer,
    },
];

export const PR_LINT_SCOPE_ENV = 'SOURDAW_PR_LINT_SCOPE';

const GLOB_DOT_SENTINEL = '\u0000';

// Node's glob matcher leaves leading dots unmatched; a sentinel prefix preserves each dot
// while letting the full target globs include dotfiles.
function encodeGlobDots(value: string): string {
    return value.replace(/(^|\/)\./gu, (_match: string, lead: string) => `${lead}${GLOB_DOT_SENTINEL}.`);
}

export function isEslintTarget(file: string): boolean {
    const encoded = encodeGlobDots(file);
    return FULL_ESLINT_TARGETS.some((pattern) => matchesGlob(encoded, encodeGlobDots(pattern)));
}

function eslintPasses(
    options: Pick<Options, 'files' | 'full'>,
    env: NodeJS.ProcessEnv = process.env
): readonly EslintPass[] {
    if (options.full) {
        return FULL_ESLINT_PASSES;
    }
    const targets = env[PR_LINT_SCOPE_ENV] === '1' ? options.files.filter(isEslintTarget) : options.files;
    if (targets.length === 0) {
        return [];
    }
    return [{ label: 'eslint', cacheGroup: undefined, targets }];
}

function runEslintPasses(options: Options): void {
    for (const pass of eslintPasses(options)) {
        runStep(
            pass.label,
            buildEslintArgv(options, [...pass.targets], process.env, pass.cacheGroup),
            eslintEnvironment(process.env, options.fix)
        );
    }
}

/**
 * Oxlint expands directories itself but not shell globs, and this runner spawns
 * without a shell: a glob target matches nothing and the pass lints only the
 * literal plugin file while still reporting success. The full run therefore
 * hands the plugins pass directories, never the ESLint glob targets.
 */
export function publicPluginTargets(options: Pick<Options, 'files' | 'full'>): string[] {
    return options.full ? [...FULL_OXLINT_TARGETS] : options.files;
}

/**
 * The agent format omits the linted-file count, so a full run uses the default
 * format, whose summary line carries it.
 */
export function buildPublicPluginsArgv(
    targets: string[],
    env: NodeJS.ProcessEnv = process.env,
    format: 'agent' | 'default' = 'agent'
): string[] {
    return [
        'exec',
        'oxlint',
        '--config=.oxlint-plugins.json',
        // The only warn rules here are the size rules on the .oxlint-plugins.json
        // files, which have their own burn-down ratchet; without --quiet every run
        // would print the known baseline warnings.
        '--quiet',
        '--no-error-on-unmatched-pattern',
        `--threads=${lintThreads(env)}`,
        `--format=${format}`,
        ...targets,
    ];
}

export const OXLINT_SOURCE_EXTENSION = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|astro)$/u;

/**
 * Oxlint prints "Finished in 1.2s on 12481 files with 102 rules using 12 threads."
 */
export function parseLintedFileCount(output: string): number | undefined {
    const match = /Finished in \S+ on (\d+) files?\b/.exec(output);
    return match?.[1] === undefined ? undefined : Number(match[1]);
}

const PUBLIC_PLUGINS_CONFIG = '.oxlint-plugins.json';

/**
 * Gitignore-style, as the linter reads them: `dir/` names a directory at any
 * depth, a pattern without a slash matches the basename at any depth, anything
 * else is a glob over the repository-relative path.
 */
export function isIgnoredByPattern(file: string, pattern: string): boolean {
    if (pattern.endsWith('/')) {
        const directory = pattern.slice(0, -1);
        return file.split('/').slice(0, -1).includes(directory);
    }
    if (!pattern.includes('/')) {
        return matchesGlob(file.slice(file.lastIndexOf('/') + 1), pattern);
    }
    return matchesGlob(file, pattern);
}

export function unignoredSourceFiles(files: readonly string[], ignorePatterns: readonly string[]): string[] {
    return files.filter(
        (file) =>
            OXLINT_SOURCE_EXTENSION.test(file) && !ignorePatterns.some((pattern) => isIgnoredByPattern(file, pattern))
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

export type OxlintConfig = { ignorePatterns: string[]; hasExtends: boolean };

export function readOxlintConfig(rootDir: string, configFile: string): OxlintConfig {
    // The unit-isolation bootstrap imports this module through the PR lint scope before the
    // workspace has dependencies; load the JSONC parser only when the config is read.
    const load = createRequire(import.meta.url);
    const ts = load('typescript') as typeof import('typescript');
    const parsed = ts.parseConfigFileTextToJson(configFile, readFileSync(resolve(rootDir, configFile), 'utf8'));
    const config: unknown = parsed.config;
    const record = isRecord(config) ? config : undefined;
    const patterns: unknown = record?.ignorePatterns;
    if (
        parsed.error !== undefined ||
        record === undefined ||
        !Array.isArray(patterns) ||
        !patterns.every((p) => typeof p === 'string')
    ) {
        throw new Error(`${configFile} has no readable ignorePatterns list`);
    }
    return { ignorePatterns: patterns, hasExtends: Object.hasOwn(record, 'extends') };
}

export function readIgnorePatterns(rootDir: string, configFile: string): string[] {
    return readOxlintConfig(rootDir, configFile).ignorePatterns;
}

/**
 * Every tracked source file the pass must lint: the ones under its targets that
 * the config does not ignore. The linter may lint more (untracked files), never
 * fewer, so the count is compared exactly rather than against a tolerance that
 * would let a whole skipped target through.
 */
export function expectedPluginFiles(
    targets: string[],
    rootDir: string = process.cwd(),
    config: string = PUBLIC_PLUGINS_CONFIG
): string[] {
    const result = spawnSync('git', ['ls-files', '-z', '--', ...targets], {
        cwd: rootDir,
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
    });
    if (result.error !== undefined || result.status !== 0) {
        throw new Error(`git ls-files failed while listing the plugin pass targets${formatSpawnOutcome(result)}`);
    }
    return unignoredSourceFiles([...new Set(result.stdout.split('\0'))], readIgnorePatterns(rootDir, config));
}

export function assertPluginCoverage(
    linted: number | undefined,
    expectedFiles: readonly string[],
    targets: readonly string[],
    label = 'oxlint-plugins'
): void {
    if (linted === undefined) {
        throw new Error(`${label} reported no linted file count, so its coverage cannot be verified`);
    }
    if (linted < expectedFiles.length) {
        throw new Error(
            `${label} linted ${linted} files but ${expectedFiles.length} tracked source files lie under its targets`
        );
    }
    for (const target of targets) {
        const contributes = expectedFiles.some((file) => file === target || file.startsWith(`${target}/`));
        if (!contributes) {
            throw new Error(`${label} target ${target} contributes no tracked source file to the pass`);
        }
    }
}

function checkPublicPlugins(options: Pick<Options, 'files' | 'full'>): void {
    const targets = publicPluginTargets(options);
    if (!options.full) {
        runStep('oxlint-plugins', buildPublicPluginsArgv(targets));
        return;
    }
    console.log('lint: oxlint-plugins started');
    const started = performance.now();
    const result = spawnSync('pnpm', buildPublicPluginsArgv(targets, process.env, 'default'), {
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
    });
    if (result.stdout) {
        process.stdout.write(result.stdout);
    }
    if (result.stderr) {
        process.stderr.write(result.stderr);
    }
    const elapsed = `${Math.round(performance.now() - started)} ms`;
    if (result.error !== undefined || result.status !== 0) {
        console.log(`lint: oxlint-plugins failed (${elapsed})`);
        throw new Error(
            `${result.error === undefined ? 'oxlint-plugins failed' : 'oxlint-plugins failed to start'}${formatSpawnOutcome(result)}`
        );
    }
    assertPluginCoverage(parseLintedFileCount(result.stdout), expectedPluginFiles(targets), targets);
    console.log(`lint: oxlint-plugins passed (${elapsed})`);
}

export function buildQualityLintArgv(targets: string[], env: NodeJS.ProcessEnv = process.env): string[] {
    return [
        'exec',
        'oxlint',
        `--config=${QUALITY_CONFIG}`,
        '--disable-nested-config',
        '--no-error-on-unmatched-pattern',
        `--threads=${lintThreads(env)}`,
        '--format=json',
        ...targets,
    ];
}

function checkQuality(options: Options, targets: string[], budget: ReturnType<typeof readQualityBudget>): void {
    const root = process.cwd();
    const label = 'oxlint-quality';
    console.log(`lint: ${label} started`);
    const started = performance.now();
    const result = spawnSync('pnpm', buildQualityLintArgv(targets), {
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
    });
    if (result.error !== undefined) {
        throw new Error(`${label} failed to start or collect output${formatSpawnOutcome(result)}`);
    }
    process.stderr.write(result.stderr);
    if (result.status !== 0 && result.status !== 1) {
        process.stderr.write(result.stdout);
        throw new Error(`${label} did not complete${formatSpawnOutcome(result)}`);
    }
    let report;
    try {
        report = parseQualityReport(result.stdout, root);
    } catch (error) {
        process.stderr.write(result.stdout);
        throw error;
    }
    if (options.full) {
        assertPluginCoverage(report.fileCount, expectedPluginFiles(targets, root, QUALITY_CONFIG), targets, label);
    }
    const verdict = reconcileQualityBudget(report, budget, options.full ? undefined : targets, root);
    for (const diagnostic of verdict.diagnostics) {
        console.error(diagnostic);
    }
    if (verdict.failed || (result.status !== 0 && !verdict.hadErrors)) {
        throw new Error(verdict.failed ? `${label} failed` : `${label} failed${formatSpawnOutcome(result)}`);
    }
    console.log(`lint: ${label} passed (${Math.round(performance.now() - started)} ms)`);
}

function main(): number {
    try {
        const options = parseArgs(process.argv.slice(2));
        const targets = options.full ? [...FULL_OXLINT_TARGETS] : options.files;
        if (existsSync('oxlint-suppressions.json')) {
            throw new Error('oxlint-suppressions.json would bypass the explicit lint quality budget');
        }
        const qualityBudget = readQualityBudget(process.cwd());
        ensureServerDependencies(targets);
        runStep('oxlint', buildOxlintArgv(options, targets));
        if (!options.fix) {
            // Check mode uses Oxlint for public JS rules. Fix mode keeps them
            // with Prettier so relocated diagnostics and their fixes converge.
            checkPublicPlugins(options);
        }
        runEslintPasses(options);
        if (options.fix) {
            // Preserve Oxlint's parser and target-admission contracts on the
            // final bytes without introducing another writer or fix loop.
            checkPublicPlugins(options);
        }
        checkQuality(options, targets, qualityBudget);
        return 0;
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        return 1;
    }
}

const invokedPath = process.argv[1] === undefined ? '' : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
    process.exit(main());
}
