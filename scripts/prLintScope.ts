import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { parseChangedRecords } from './prValidationScopeCheckout.ts';

const RUST_SOURCE = /^crates\/[\w-]+\/(?:src|tests)\/(?:[\w-]+\/)*[\w-]+\.rs$/u;
const UNIT_SPEC = /^src\/(?:[\w-]+\/)*__tests__\/(?:[\w-]+\/)*[\w.-]+\.spec\.ts$/u;
const MAX_FILES = 20;
const FULL = { mode: 'full' } as const;

type LintPlan =
    typeof FULL | { mode: 'rust-only'; checkout: string } | { mode: 'files'; checkout: string; files: string[] };

function git(root: string, args: string[]): string {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}

function isRegularFile(root: string, path: string): boolean {
    return lstatSync(resolve(root, path), { throwIfNoEntry: false })?.isFile() === true;
}

function callbackBody(node: ts.Node): ts.Block | undefined {
    if (!ts.isExpressionStatement(node) || !ts.isCallExpression(node.expression)) {
        return undefined;
    }
    const { expression, arguments: args } = node.expression;
    if (!ts.isIdentifier(expression) || (expression.text !== 'it' && expression.text !== 'test')) {
        return undefined;
    }
    const callback = args[1];
    if (!callback || (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback))) {
        return undefined;
    }
    return ts.isBlock(callback.body) ? callback.body : undefined;
}

/** Keep module shape, directives, dependency edges, and all code outside test callbacks byte-identical. */
function unchangedTestSource(path: string, source: string): string | undefined {
    if (ts.transpileModule(source, { fileName: path, reportDiagnostics: true }).diagnostics?.length) {
        return undefined;
    }
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false);
    if (
        !ts.isExternalModule(file) ||
        file.statements.some(
            (statement) =>
                ts.isExportAssignment(statement) ||
                ts.isExportDeclaration(statement) ||
                ts.isModuleDeclaration(statement) ||
                (ts.canHaveModifiers(statement) &&
                    ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword))
        )
    ) {
        return undefined;
    }
    const fragments: string[] = [];
    let cursor = 0;
    function visit(node: ts.Node): void {
        const body = callbackBody(node);
        if (body) {
            const start = body.getStart(file);
            // These bodies cannot load types, declare ambient names, or publish CommonJS exports.
            // Backslash escapes can spell an identifier without its literal name in the source.
            if (!/\b(?:import|require|declare|module|exports)\b|\\|\/\/\//u.test(source.slice(start, body.end))) {
                fragments.push(source.slice(cursor, start));
                cursor = body.end;
                return;
            }
        }
        ts.forEachChild(node, visit);
    }
    visit(file);
    if (fragments.length === 0) {
        return undefined;
    }
    fragments.push(source.slice(cursor));
    return JSON.stringify(fragments);
}

function isTestBodyEdit(root: string, path: string, firstParent: string, checkout: string): boolean {
    const before = unchangedTestSource(path, git(root, ['show', `${firstParent}:${path}`]));
    return before !== undefined && before === unchangedTestSource(path, git(root, ['show', `${checkout}:${path}`]));
}

export function planPrLint(
    root: string,
    candidateHead: string,
    { checkout, firstParent, diff }: { checkout: string; firstParent: string; diff: string }
): LintPlan {
    if (checkout === candidateHead) {
        return FULL;
    }
    try {
        const records = parseChangedRecords(diff);
        // None of the lint engines generate or lint JavaScript from Rust source.
        if (
            records.every(
                ({ path, status }) =>
                    (status === 'A' || status === 'M') && RUST_SOURCE.test(path) && isRegularFile(root, path)
            )
        ) {
            return { mode: 'rust-only', checkout };
        }
        if (
            records.length <= MAX_FILES &&
            records.every(
                ({ path, status }) =>
                    status === 'M' &&
                    UNIT_SPEC.test(path) &&
                    isRegularFile(root, path) &&
                    isTestBodyEdit(root, path, firstParent, checkout)
            )
        ) {
            return { mode: 'files', checkout, files: records.map(({ path }) => path).sort() };
        }
    } catch {
        return FULL;
    }
    return FULL;
}

function validTargetPaths(root: string, paths: unknown[]): paths is string[] {
    const isTarget = (path: unknown): path is string =>
        typeof path === 'string' && UNIT_SPEC.test(path) && isRegularFile(root, path);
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
