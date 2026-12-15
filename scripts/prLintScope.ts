import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const UNIT_SPEC = /^src\/(?:[\w-]+\/)*__tests__\/(?:[\w-]+\/)*[\w.-]+\.spec\.ts$/u;
const PRODUCT_SOURCE = /^src\/(?:app|components|helpers|infra|modules|routes|utils)\/(?:[\w-]+\/)*[\w-]+\.ts$/u;
const NON_PRODUCT_DIRECTORY =
    /\/(?:__\w+__|tests?|testing|mocks?|fixtures?|generated|vendor|wasm|build|dist|node_modules|public|coverage|storybook-static)\//iu;
export const MAX_FILES = 20;
export const FULL = { mode: 'full' } as const;

export type LintPlan =
    typeof FULL | { mode: 'rust-only'; checkout: string } | { mode: 'files'; checkout: string; files: string[] };

export function git(root: string, args: string[]): string {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}

export function isRegularFile(root: string, path: string): boolean {
    return lstatSync(resolve(root, path), { throwIfNoEntry: false })?.isFile() === true;
}

export function isLintTargetPath(path: string): boolean {
    return (
        UNIT_SPEC.test(path) ||
        (PRODUCT_SOURCE.test(path) && !NON_PRODUCT_DIRECTORY.test(path) && !path.endsWith('/setupTests.ts'))
    );
}

function validTargetPaths(root: string, paths: unknown[]): paths is string[] {
    const isTarget = (path: unknown): path is string =>
        typeof path === 'string' && isLintTargetPath(path) && isRegularFile(root, path);
    return (
        paths.length > 0 && paths.length <= MAX_FILES && new Set(paths).size === paths.length && paths.every(isTarget)
    );
}

function readPlan(root: string, value: string | undefined, expectedCheckout: string | undefined): LintPlan {
    if (!value || !expectedCheckout || !/^[a-f0-9]{40}$/u.test(expectedCheckout)) {
        return FULL;
    }
    try {
        const plan: unknown = JSON.parse(value);
        if (
            !plan ||
            typeof plan !== 'object' ||
            !('mode' in plan) ||
            !('checkout' in plan) ||
            plan.checkout !== expectedCheckout ||
            git(root, ['rev-parse', 'HEAD']).trim() !== expectedCheckout
        ) {
            return FULL;
        }
        const keyCount = Object.keys(plan).length;
        if (plan.mode === 'rust-only' && keyCount === 2) {
            return { mode: 'rust-only', checkout: expectedCheckout };
        }
        if (plan.mode === 'files' && keyCount === 3 && 'files' in plan && Array.isArray(plan.files)) {
            if (validTargetPaths(root, plan.files)) {
                return { mode: 'files', checkout: expectedCheckout, files: plan.files };
            }
        }
    } catch {
        return FULL;
    }
    return FULL;
}

function runPrLint(root: string): number {
    const plan = readPlan(root, process.env.PR_LINT_PLAN, process.env.GITHUB_SHA);
    if (plan.mode === 'rust-only') {
        console.log(
            'lint: the verified merge changes only Rust source; no JavaScript or TypeScript lint inputs changed'
        );
        return 0;
    }
    const args = plan.mode === 'files' ? ['lint', '--', ...plan.files] : ['lint:full'];
    const result = spawnSync('pnpm', args, { cwd: root, stdio: 'inherit' });
    if (result.error) {
        throw result.error;
    }
    return result.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exitCode = runPrLint(process.cwd());
}
