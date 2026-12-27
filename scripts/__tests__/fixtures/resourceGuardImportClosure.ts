import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';

import ts from 'typescript';

function isRequireCallExpression(expression: ts.Expression): boolean {
    if (ts.isIdentifier(expression)) {
        return expression.text === 'require';
    }
    if (ts.isPropertyAccessExpression(expression)) {
        return (
            ts.isIdentifier(expression.expression) &&
            expression.expression.text === 'require' &&
            expression.name.text === 'resolve'
        );
    }
    return false;
}

function recordSpecifierOrComputed(
    expression: ts.Expression | undefined,
    computedLabel: string,
    specifiers: Set<string>,
    computedDynamic: Set<string>
): void {
    if (expression !== undefined && ts.isStringLiteralLike(expression)) {
        specifiers.add(expression.text);
        return;
    }
    computedDynamic.add(computedLabel);
}

/** Collect static module specifiers and computed dynamic import/require shapes from a TypeScript or JavaScript source file. */
export function inspectModuleSpecifiers(
    filePath: string,
    source: string
): { specifiers: string[]; computedDynamic: string[] } {
    const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
    const specifiers = new Set<string>();
    const computedDynamic = new Set<string>();

    function visit(node: ts.Node): void {
        if (ts.isImportDeclaration(node)) {
            if (ts.isStringLiteralLike(node.moduleSpecifier)) {
                specifiers.add(node.moduleSpecifier.text);
            }
        } else if (ts.isExportDeclaration(node)) {
            if (node.moduleSpecifier !== undefined && ts.isStringLiteralLike(node.moduleSpecifier)) {
                specifiers.add(node.moduleSpecifier.text);
            }
        } else if (ts.isImportEqualsDeclaration(node)) {
            if (ts.isExternalModuleReference(node.moduleReference)) {
                recordSpecifierOrComputed(node.moduleReference.expression, 'import=...', specifiers, computedDynamic);
            }
        } else if (ts.isCallExpression(node)) {
            if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
                recordSpecifierOrComputed(node.arguments[0], 'import(...)', specifiers, computedDynamic);
            } else if (isRequireCallExpression(node.expression)) {
                recordSpecifierOrComputed(node.arguments[0], 'require(...)', specifiers, computedDynamic);
            }
        }
        ts.forEachChild(node, visit);
    }

    ts.forEachChild(sourceFile, visit);
    return {
        specifiers: [...specifiers],
        computedDynamic: [...computedDynamic],
    };
}

function resolveRelativeModule(repositoryRoot: string, currentFile: string, specifier: string): string {
    const base = posix.join(posix.dirname(currentFile), specifier);
    const candidates = [base, `${base}.ts`, `${base}.mts`, `${base}/index.ts`];
    for (const candidate of candidates) {
        const fullPath = join(repositoryRoot, candidate);
        if (existsSync(fullPath) && statSync(fullPath).isFile()) {
            return candidate;
        }
    }
    throw new Error(`Unable to resolve relative module "${specifier}" from "${currentFile}"`);
}

/** Return the deduplicated repository-relative paths reachable from `entry` via relative specifiers. */
export function collectRelativeImportClosure(repositoryRoot: string, entry: string): string[] {
    const closure = new Set<string>();
    const pending = [entry.replaceAll('\\', '/')];
    while (pending.length > 0) {
        const current = pending.pop();
        if (current === undefined || closure.has(current)) {
            continue;
        }
        closure.add(current);
        const source = readFileSync(join(repositoryRoot, current), 'utf8');
        const { specifiers } = inspectModuleSpecifiers(current, source);
        for (const specifier of specifiers) {
            if (specifier.startsWith('.')) {
                pending.push(resolveRelativeModule(repositoryRoot, current, specifier));
            }
        }
    }
    return [...closure];
}
