import {
    FULL,
    isLintTargetPath,
    isRegularFile,
    isUnsafeLintTargetPath,
    LINT_FULL_REASON,
    type LintChange,
    type LintPlan,
    type LintSkip,
} from './prLintScope.ts';
import { canonicalChangedRecords, parseChangedRecords } from './prValidationScopeCheckout.ts';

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
]);
const LINT_RULE_EXTENSION = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json)$/u;
const LINT_CONFIG_BASENAMES = new Set([
    'tsconfig.json',
    '.oxlintrc.json',
    '.oxlint-plugins.json',
    '.oxlint-quality.json',
    '.prettierrc',
]);
const LINT_CONFIG_BASENAME_PATTERNS = [
    /^tsconfig\..+\.json$/u,
    /^\.oxlint-preflight-.*\.json$/u,
    /^eslint\.config\..+$/u,
    /^\.prettierrc\..+$/u,
    /^prettier\.config\..+$/u,
];

function isLintConfigBasename(path: string): boolean {
    const basename = path.slice(path.lastIndexOf('/') + 1);
    return (
        LINT_CONFIG_BASENAMES.has(basename) || LINT_CONFIG_BASENAME_PATTERNS.some((pattern) => pattern.test(basename))
    );
}

function isRuleConfigBaselineChange(path: string): boolean {
    if (LINT_RULE_CONFIG_BASELINE_PATHS.has(path) || isLintConfigBasename(path)) {
        return true;
    }
    if (!path.startsWith('scripts/lint/') && !path.startsWith('scripts/oxlintCraft/')) {
        return false;
    }
    return !path.includes('/__tests__/') && LINT_RULE_EXTENSION.test(path);
}

function compareText(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    return left > right ? 1 : 0;
}

export function planPrLint(
    root: string,
    _candidateHead: string,
    { checkout, firstParent: _firstParent, diff }: { checkout: string; firstParent: string; diff: string }
): LintPlan {
    try {
        const changes = canonicalChangedRecords(parseChangedRecords(diff));
        if (changes.some(({ path }) => isRuleConfigBaselineChange(path))) {
            return { mode: 'full', reason: LINT_FULL_REASON };
        }
        const files: string[] = [];
        const skipped: LintSkip[] = [];
        for (const { path, status } of changes) {
            if (status === 'D') {
                if (isRegularFile(root, path)) {
                    return FULL;
                }
                skipped.push({ path, reason: 'deleted' });
                continue;
            }
            if (!isRegularFile(root, path)) {
                if (!status.startsWith('R')) {
                    return FULL;
                }
                skipped.push({ path, reason: 'deleted' });
                continue;
            }
            if (isLintTargetPath(root, path)) {
                if (isUnsafeLintTargetPath(path)) {
                    return FULL;
                }
                files.push(path);
                continue;
            }
            skipped.push({ path, reason: 'not-a-lint-target' });
        }
        files.sort(compareText);
        skipped.sort((left, right) => compareText(left.path, right.path));
        const declaredChanges: LintChange[] = changes.map(({ path, status }) => ({ path, status }));
        if (files.length > 0) {
            return { mode: 'files', checkout, diff, changes: declaredChanges, files, skipped };
        }
        return { mode: 'skipped', checkout, diff, changes: declaredChanges, skipped };
    } catch {
        return FULL;
    }
}
