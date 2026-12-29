import {
    FULL,
    isLintRuleConfigBaselineChange,
    isLintTargetPath,
    isRegularFile,
    isUnsafeLintTargetPath,
    LINT_FULL_REASON,
    pathHasEntry,
    type LintChange,
    type LintPlan,
    type LintSkip,
} from './prLintScope.ts';
import { canonicalChangedRecords, parseChangedRecords } from './prValidationScopeCheckout.ts';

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
        if (changes.some(({ path }) => isLintRuleConfigBaselineChange(path))) {
            return { mode: 'full', reason: LINT_FULL_REASON };
        }
        const files: string[] = [];
        const skipped: LintSkip[] = [];
        for (const { path, status } of changes) {
            if (status === 'D') {
                if (pathHasEntry(root, path)) {
                    return FULL;
                }
                skipped.push({ path, reason: 'deleted' });
                continue;
            }
            if (!isRegularFile(root, path)) {
                if (!status.startsWith('R') || pathHasEntry(root, path)) {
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
