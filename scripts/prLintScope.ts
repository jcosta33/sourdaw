import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { parseChangedRecords } from './prValidationScopeCheckout.ts';

const RUST_SOURCE = /^crates\/[\w-]+\/(?:src|tests)\/(?:[\w-]+\/)*[\w-]+\.rs$/u;
const UNIT_SPEC = /^src\/(?:[\w-]+\/)*__tests__\/(?:[\w-]+\/)*[\w.-]+\.spec\.ts$/u;
const PRODUCT_SOURCE = /^src\/(?:app|components|helpers|infra|modules|routes|utils)\/(?:[\w-]+\/)*[\w-]+\.ts$/u;
const NON_PRODUCT_DIRECTORY =
    /\/(?:__\w+__|tests?|testing|mocks?|fixtures?|generated|vendor|wasm|build|dist|node_modules|public|coverage|storybook-static)\//iu;
const BODY_MODULE_SYNTAX = /\b(?:import|require|declare|module|exports)\b|\\|\/\/\//u;
const PRODUCT_BODY_DECLARATION = /\b(?:export|namespace|global)\b|@ts-/u;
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

function parseModule(path: string, source: string): ts.SourceFile | undefined {
    if (ts.transpileModule(source, { fileName: path, reportDiagnostics: true }).diagnostics?.length) {
        return undefined;
    }
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false);
    return ts.isExternalModule(file) ? file : undefined;
}

function unchangedSource(file: ts.SourceFile, bodies: ts.Block[]): string | undefined {
    if (bodies.length === 0) {
        return undefined;
    }
    const fragments: string[] = [];
    let cursor = 0;
    for (const body of bodies) {
        fragments.push(file.text.slice(cursor, body.getStart(file)));
        cursor = body.end;
    }
    fragments.push(file.text.slice(cursor));
    return JSON.stringify(fragments);
}

/** Keep module shape, directives, dependency edges, and all code outside test callbacks byte-identical. */
function unchangedTestSource(file: ts.SourceFile): string | undefined {
    if (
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
    const bodies: ts.Block[] = [];
    function visit(node: ts.Node): void {
        const body = callbackBody(node);
        if (body && !BODY_MODULE_SYNTAX.test(body.getText(file))) {
            bodies.push(body);
            return;
        }
        ts.forEachChild(node, visit);
    }
    visit(file);
    return unchangedSource(file, bodies);
}

function hasValueLookup(node: ts.Node): boolean {
    return (
        ts.isTypeQueryNode(node) || ts.isComputedPropertyName(node) || ts.forEachChild(node, hasValueLookup) === true
    );
}

function hasBodyIndependentSignature(declaration: ts.FunctionDeclaration): boolean {
    if (
        declaration.type === undefined ||
        !declaration.parameters.every(
            ({ name, type, initializer }) => ts.isIdentifier(name) && type !== undefined && initializer === undefined
        )
    ) {
        return false;
    }
    // TypeScript can resolve value names in a return annotation or generic constraint against the function body.
    return !ts.forEachChild(declaration, (node) => node !== declaration.body && hasValueLookup(node));
}

function unchangedProductSource(file: ts.SourceFile): string | undefined {
    // Git output is decoded as UTF-8. A replacement character prevents a byte comparison.
    if (file.text.includes('\uFFFD')) {
        return undefined;
    }
    const bodies: ts.Block[] = [];
    for (const statement of file.statements) {
        if (
            !ts.isFunctionDeclaration(statement) ||
            !statement.name ||
            !statement.body ||
            !hasBodyIndependentSignature(statement)
        ) {
            continue;
        }
        // Imports and ambient or CommonJS declarations can affect other files even when a signature is fixed.
        // Backslash escapes can spell an identifier without its literal name in the source.
        const text = statement.body.getText(file);
        if (!BODY_MODULE_SYNTAX.test(text) && !PRODUCT_BODY_DECLARATION.test(text)) {
            bodies.push(statement.body);
        }
    }
    if (bodies.length > 0) {
        // The cross-file lint rules must be able to read the same top-level export shape in both revisions.
        const load = createRequire(import.meta.url);
        const { parseForESLint } = load('@typescript-eslint/parser') as typeof import('@typescript-eslint/parser');
        parseForESLint(file.text, { filePath: file.fileName, sourceType: 'module', ecmaVersion: 'latest' });
    }
    return unchangedSource(file, bodies);
}

function isLintTargetPath(path: string): boolean {
    return (
        UNIT_SPEC.test(path) ||
        (PRODUCT_SOURCE.test(path) && !NON_PRODUCT_DIRECTORY.test(path) && !path.endsWith('/setupTests.ts'))
    );
}

function isIsolatedEdit(root: string, path: string, firstParent: string, checkout: string): boolean {
    const select = UNIT_SPEC.test(path) ? unchangedTestSource : unchangedProductSource;
    const before = parseModule(path, git(root, ['show', `${firstParent}:${path}`]));
    const unchanged = before && select(before);
    if (unchanged === undefined) {
        return false;
    }
    const after = parseModule(path, git(root, ['show', `${checkout}:${path}`]));
    return after !== undefined && unchanged === select(after);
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
                    isLintTargetPath(path) &&
                    isRegularFile(root, path) &&
                    isIsolatedEdit(root, path, firstParent, checkout)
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
