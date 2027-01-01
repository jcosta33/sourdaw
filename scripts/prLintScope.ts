import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { FULL_OXLINT_TARGETS } from './lintTargets.ts';
import { canonicalChangedRecords, parseChangedRecords } from './prValidationScopeCheckout.ts';
import { OXLINT_SOURCE_EXTENSION, PR_LINT_SCOPE_ENV } from './runLint.ts';
import { findRecordedRustSizeCeilingFindings, isRustSizeCeilingTriggerPath } from './rustSizeCeilings.ts';

export const UNIT_SPEC = /^src\/(?:[\w-]+\/)*__tests__\/(?:[\w-]+\/)*[\w.-]+\.spec\.ts$/u;
export const LINT_SOURCE_EXTENSION = OXLINT_SOURCE_EXTENSION;
export const LINT_FULL_REASON = 'lint-rule-config-or-baseline' as const;
export const FULL = { mode: 'full' } as const;

const CHANGE_STATUS = /^(?:[AMDUT]|[RC]\d+)$/u;
const CHECKOUT_SHA = /^[a-f0-9]{40}$/u;
const UNSAFE_LINT_TARGET_CHARACTERS = '*?[]{}!\\:';
const LINT_RULE_CONFIG_BASELINE_PATHS = new Set([
    '.oxlintrc.json',
    '.oxlint-plugins.json',
    '.oxlint-quality.json',
    '.oxlint-preflight-native.json',
    '.oxlint-preflight-quality.json',
    'eslint.config.mjs',
    'eslint-suppressions.json',
    'oxlint-suppressions.json',
    'oxlint-quality-baseline.json',
    'eslint.size-baseline.mjs',
    'eslint.size-baseline.d.mts',
    'oxlint.craft-baseline.mjs',
    'oxlint.craft-baseline.d.mts',
    'tsconfig.eslint.json',
    'tsconfig.eslint-config.json',
    'scripts/lintTargets.ts',
    'scripts/lintQualityBudget.ts',
    'scripts/lintSizeCeilings.json',
    'scripts/lintSizeCeilings.ts',
    'scripts/rustSizeCeilings.json',
    'scripts/rustSizeCeilings.ts',
]);
const LINT_RULE_EXTENSION = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json)$/u;
const LINT_CONFIG_BASENAMES = new Set([
    'tsconfig.json',
    '.oxlintrc.json',
    '.oxlintrc.jsonc',
    '.oxlintrc',
    '.oxlint-plugins.json',
    '.oxlint-quality.json',
    '.editorconfig',
    '.eslintignore',
    '.gitignore',
    '.prettierrc',
    '.prettierignore',
]);
const LINT_CONFIG_BASENAME_PATTERNS = [
    /^tsconfig\..+\.json$/u,
    /^\.oxlint-preflight-.*\.json$/u,
    /^eslint\.config\..+$/u,
    /^\.prettierrc\..+$/u,
    /^prettier\.config\..+$/u,
    /^oxlint\.config\..+$/u,
];

function isLintConfigBasename(path: string): boolean {
    const basename = path.slice(path.lastIndexOf('/') + 1);
    return (
        LINT_CONFIG_BASENAMES.has(basename) || LINT_CONFIG_BASENAME_PATTERNS.some((pattern) => pattern.test(basename))
    );
}

export function isLintRuleConfigBaselineChange(path: string): boolean {
    if (LINT_RULE_CONFIG_BASELINE_PATHS.has(path) || isLintConfigBasename(path)) {
        return true;
    }
    if (!path.startsWith('scripts/lint/') && !path.startsWith('scripts/oxlintCraft/')) {
        return false;
    }
    return !path.includes('/__tests__/') && LINT_RULE_EXTENSION.test(path);
}

export type LintChange = { path: string; status: string };
export type LintSkipReason = 'deleted' | 'not-a-lint-target';
export type LintSkip = { path: string; reason: LintSkipReason };
export type LintPlan =
    | typeof FULL
    | { mode: 'full'; reason: typeof LINT_FULL_REASON }
    | {
          mode: 'files';
          checkout: string;
          diff: string;
          changes: LintChange[];
          files: string[];
          skipped: LintSkip[];
      }
    | { mode: 'skipped'; checkout: string; diff: string; changes: LintChange[]; skipped: LintSkip[] };

export function git(root: string, args: string[]): string {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}

export function isRegularFile(root: string, path: string): boolean {
    return lstatSync(resolve(root, path), { throwIfNoEntry: false })?.isFile() === true;
}

export function pathHasEntry(root: string, path: string): boolean {
    return lstatSync(resolve(root, path), { throwIfNoEntry: false }) !== undefined;
}

export function isUnsafeLintTargetPath(path: string): boolean {
    return [...path].some((character) => {
        const code = character.charCodeAt(0);
        return code < 32 || code === 127 || code === 0xfffd || UNSAFE_LINT_TARGET_CHARACTERS.includes(character);
    });
}

function isUnderLintRoot(path: string): boolean {
    return FULL_OXLINT_TARGETS.some((target) => path.startsWith(`${target}/`));
}

export function isLintTargetPath(path: string): boolean {
    return LINT_SOURCE_EXTENSION.test(path) && isUnderLintRoot(path);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isRelativePath(value: unknown): value is string {
    return typeof value === 'string' && value !== '' && !value.startsWith('/') && !value.split('/').includes('..');
}

function isLintChange(value: unknown): value is LintChange {
    return (
        isRecord(value) &&
        hasExactKeys(value, ['path', 'status']) &&
        isRelativePath(value.path) &&
        typeof value.status === 'string' &&
        CHANGE_STATUS.test(value.status)
    );
}

function areValidChanges(value: unknown): value is LintChange[] {
    return (
        Array.isArray(value) &&
        value.length > 0 &&
        value.every(isLintChange) &&
        new Set(value.map(({ path }) => path)).size === value.length
    );
}

function isLintSkip(value: unknown): value is LintSkip {
    return (
        isRecord(value) &&
        hasExactKeys(value, ['path', 'reason']) &&
        isRelativePath(value.path) &&
        (value.reason === 'deleted' || value.reason === 'not-a-lint-target')
    );
}

function areValidSkips(value: unknown): value is LintSkip[] {
    return (
        Array.isArray(value) && value.every(isLintSkip) && new Set(value.map(({ path }) => path)).size === value.length
    );
}

function validRelativePaths(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(isRelativePath);
}

function compareText(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    return left > right ? 1 : 0;
}

type ExpectedLint = { files: string[]; skipped: LintSkip[] };

function expectedLintPlan(root: string, changes: readonly LintChange[]): ExpectedLint | undefined {
    if (changes.some(({ path }) => isLintRuleConfigBaselineChange(path))) {
        return undefined;
    }
    const files: string[] = [];
    const skipped: LintSkip[] = [];
    for (const { path, status } of changes) {
        if (status === 'D') {
            if (pathHasEntry(root, path)) {
                return undefined;
            }
            skipped.push({ path, reason: 'deleted' });
            continue;
        }
        if (!isRegularFile(root, path)) {
            if (!status.startsWith('R') || pathHasEntry(root, path)) {
                return undefined;
            }
            skipped.push({ path, reason: 'deleted' });
            continue;
        }
        if (isLintTargetPath(path)) {
            if (isUnsafeLintTargetPath(path)) {
                return undefined;
            }
            files.push(path);
            continue;
        }
        skipped.push({ path, reason: 'not-a-lint-target' });
    }
    files.sort(compareText);
    skipped.sort((left, right) => compareText(left.path, right.path));
    return { files, skipped };
}

function sameStrings(actual: readonly string[], expected: readonly string[]): boolean {
    return actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

function sameSkips(actual: readonly LintSkip[], expected: readonly LintSkip[]): boolean {
    return (
        actual.length === expected.length &&
        actual.every((entry, index) => {
            const other = expected[index];
            return other !== undefined && entry.path === other.path && entry.reason === other.reason;
        })
    );
}

function sameChanges(actual: readonly LintChange[], expected: readonly LintChange[]): boolean {
    return (
        actual.length === expected.length &&
        actual.every((entry, index) => {
            const other = expected[index];
            return other !== undefined && entry.path === other.path && entry.status === other.status;
        })
    );
}

const FOCUSED_PLAN_KEYS = ['mode', 'checkout', 'diff', 'changes', 'skipped'] as const;
const FOCUSED_FILES_PLAN_KEYS = [...FOCUSED_PLAN_KEYS, 'files'] as const;

function hasFocusedPlanKeys(plan: Record<string, unknown>, mode: 'files' | 'skipped'): boolean {
    if (mode === 'files') {
        return hasExactKeys(plan, FOCUSED_FILES_PLAN_KEYS);
    }
    return hasExactKeys(plan, FOCUSED_PLAN_KEYS);
}

type FocusedPlanHeader = { checkout: string; diff: string; changes: LintChange[]; skipped: LintSkip[] };

function focusedPlanHeader(plan: Record<string, unknown>, expectedCheckout: string): FocusedPlanHeader | undefined {
    const { checkout, diff, changes, skipped } = plan;
    if (
        typeof checkout !== 'string' ||
        typeof diff !== 'string' ||
        checkout !== expectedCheckout ||
        !areValidChanges(changes) ||
        !areValidSkips(skipped)
    ) {
        return undefined;
    }
    return { checkout, diff, changes, skipped };
}

function declaredPlanFiles(mode: 'files' | 'skipped', plan: Record<string, unknown>): string[] | undefined | null {
    if (mode === 'skipped') {
        return undefined;
    }
    const declared = plan.files;
    if (!validRelativePaths(declared) || declared.length === 0 || new Set(declared).size !== declared.length) {
        return null;
    }
    return declared;
}

function matchesExpectedPlan(
    files: string[] | undefined,
    skipped: readonly LintSkip[],
    expected: ExpectedLint
): boolean {
    if (files === undefined) {
        return expected.files.length === 0 && sameSkips(skipped, expected.skipped);
    }
    return expected.files.length > 0 && sameStrings(files, expected.files) && sameSkips(skipped, expected.skipped);
}

function readFocusedPlan(
    root: string,
    mode: 'files' | 'skipped',
    plan: Record<string, unknown>,
    expectedCheckout: string | undefined
): LintPlan {
    if (!hasFocusedPlanKeys(plan, mode)) {
        return FULL;
    }
    if (expectedCheckout === undefined || !CHECKOUT_SHA.test(expectedCheckout)) {
        return FULL;
    }
    const header = focusedPlanHeader(plan, expectedCheckout);
    if (header === undefined) {
        return FULL;
    }
    const files = declaredPlanFiles(mode, plan);
    if (files === null) {
        return FULL;
    }
    try {
        if (git(root, ['rev-parse', 'HEAD']).trim() !== expectedCheckout) {
            return FULL;
        }
        const evidence = canonicalChangedRecords(parseChangedRecords(header.diff));
        if (!sameChanges(header.changes, evidence)) {
            return FULL;
        }
        const expected = expectedLintPlan(root, evidence);
        if (expected === undefined || !matchesExpectedPlan(files, header.skipped, expected)) {
            return FULL;
        }
        if (files === undefined) {
            return { mode: 'skipped', ...header };
        }
        return { mode: 'files', ...header, files };
    } catch {
        return FULL;
    }
}

function readPlan(root: string, value: string | undefined, expectedCheckout: string | undefined): LintPlan {
    if (!value) {
        return FULL;
    }
    let plan: unknown;
    try {
        plan = JSON.parse(value);
    } catch {
        return FULL;
    }
    if (!isRecord(plan) || typeof plan.mode !== 'string') {
        return FULL;
    }
    if (plan.mode === 'full') {
        if (hasExactKeys(plan, ['mode', 'reason']) && plan.reason === LINT_FULL_REASON) {
            return { mode: 'full', reason: LINT_FULL_REASON };
        }
        return FULL;
    }
    if (plan.mode !== 'files' && plan.mode !== 'skipped') {
        return FULL;
    }
    return readFocusedPlan(root, plan.mode, plan, expectedCheckout);
}

function logSkips(skipped: readonly LintSkip[]): void {
    for (const { path, reason } of skipped) {
        console.log(`lint: skip ${path} (${reason})`);
    }
}

function runPnpm(root: string, args: string[], env: NodeJS.ProcessEnv = process.env): number {
    const result = spawnSync('pnpm', args, { cwd: root, env, stdio: 'inherit' });
    if (result.error) {
        throw result.error;
    }
    return result.status ?? 1;
}

function runRustSizeCeilings(root: string): number {
    try {
        const findings = findRecordedRustSizeCeilingFindings(root);
        if (findings.length > 0) {
            process.stderr.write(`${findings.join('\n')}\n`);
            return 1;
        }
        return 0;
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
    }
}

function runPrLint(root: string): number {
    const plan = readPlan(root, process.env.PR_LINT_PLAN, process.env.GITHUB_SHA);
    const shouldCheckRustCeilings =
        plan.mode === 'full' || plan.changes.some(({ path }) => isRustSizeCeilingTriggerPath(path));
    let lintStatus = 0;
    if (plan.mode === 'skipped') {
        logSkips(plan.skipped);
        console.log('lint: no changed or added lint targets');
    } else if (plan.mode === 'files') {
        logSkips(plan.skipped);
        lintStatus = runPnpm(root, ['lint', '--', ...plan.files], {
            ...process.env,
            [PR_LINT_SCOPE_ENV]: '1',
        });
    } else {
        if ('reason' in plan) {
            console.log(`lint: full repository lint required: ${plan.reason}`);
        }
        lintStatus = runPnpm(root, ['lint:full']);
    }
    const rustStatus = shouldCheckRustCeilings ? runRustSizeCeilings(root) : 0;
    return lintStatus !== 0 ? lintStatus : rustStatus;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exitCode = runPrLint(process.cwd());
}
