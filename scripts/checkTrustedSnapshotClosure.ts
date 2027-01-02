#!/usr/bin/env node
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import {
    BOOTSTRAP_PATH,
    TRUSTED_COMMAND_CLOSURES_PATH,
    TRUSTED_RUNTIME_ENTRY_PATH,
    parseTrustedCommandClosures,
    type TrustedGithubWriteCommand,
} from './trusted-github/command-closures.ts';
import {
    bareModuleSpecifiers,
    localModuleDependencies,
    snapshotImportSpecifiers,
} from './trusted-github/import-scan.ts';
import { trustedLocalImportClosure } from './trustedLocalImportClosure.ts';

type BindingKind = 'require' | 'createRequire' | 'moduleNamespace' | 'other';

type ScanState = {
    shapes: Set<string>;
    scopes: Map<string, BindingKind>[];
};

const COMPUTED_IMPORT_SHAPE = 'import(...)';
const COMPUTED_REQUIRE_SHAPE = 'require(...)';
const COMPUTED_CREATE_REQUIRE_SHAPE = 'createRequire(...)(...)';
const LOADER_EXEMPT_SPECIFIER = 'yaml';

function unwrapExpression(expr: ts.Expression): ts.Expression {
    let current = expr;
    for (;;) {
        if (
            ts.isParenthesizedExpression(current) ||
            ts.isAsExpression(current) ||
            ts.isSatisfiesExpression(current) ||
            ts.isTypeAssertionExpression(current) ||
            ts.isNonNullExpression(current)
        ) {
            current = current.expression;
            continue;
        }
        if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken) {
            current = current.right;
            continue;
        }
        return current;
    }
}

function isStaticModuleSpecifier(expr: ts.Expression): boolean {
    let current = expr;
    for (;;) {
        if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current)) {
            current = current.expression;
            continue;
        }
        return ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current);
    }
}

function isNodeModuleSpecifier(specifier: ts.Expression): boolean {
    return ts.isStringLiteral(specifier) && (specifier.text === 'node:module' || specifier.text === 'module');
}

function currentScope(state: ScanState): Map<string, BindingKind> {
    return state.scopes[state.scopes.length - 1]!;
}

function resolveBinding(state: ScanState, name: string): BindingKind | undefined {
    for (let index = state.scopes.length - 1; index >= 0; index -= 1) {
        const found = state.scopes[index]!.get(name);
        if (found !== undefined) {
            return found;
        }
    }
    if (name === 'require') {
        return 'require';
    }
    if (name === 'createRequire') {
        return 'createRequire';
    }
    return undefined;
}

function classifyLoader(state: ScanState, expr: ts.Expression): 'require' | 'createRequire' | undefined {
    const inner = unwrapExpression(expr);
    if (ts.isIdentifier(inner)) {
        const binding = resolveBinding(state, inner.text);
        return binding === 'require' || binding === 'createRequire' ? binding : undefined;
    }
    if (ts.isPropertyAccessExpression(inner)) {
        const base = unwrapExpression(inner.expression);
        if (
            ts.isIdentifier(base) &&
            resolveBinding(state, base.text) === 'moduleNamespace' &&
            inner.name.text === 'createRequire'
        ) {
            return 'createRequire';
        }
        if (inner.name.text === 'resolve' && classifyLoader(state, inner.expression) === 'require') {
            return 'require';
        }
        return undefined;
    }
    if (ts.isCallExpression(inner)) {
        const callee = unwrapExpression(inner.expression);
        if (classifyLoader(state, callee) === 'createRequire') {
            return 'require';
        }
        if (
            ts.isPropertyAccessExpression(callee) &&
            callee.name.text === 'bind' &&
            classifyLoader(state, callee.expression) === 'require'
        ) {
            return 'require';
        }
    }
    return undefined;
}

function bindPattern(state: ScanState, pattern: ts.BindingName, initializer?: ts.Expression): void {
    if (ts.isIdentifier(pattern)) {
        const kind = initializer !== undefined ? (classifyLoader(state, initializer) ?? 'other') : 'other';
        currentScope(state).set(pattern.text, kind);
        return;
    }
    for (const element of pattern.elements) {
        if (ts.isOmittedExpression(element)) {
            continue;
        }
        if (element.propertyName !== undefined && ts.isComputedPropertyName(element.propertyName)) {
            visitNode(state, element.propertyName.expression);
        }
        if (element.initializer !== undefined) {
            visitNode(state, element.initializer);
        }
        bindPattern(state, element.name, element.initializer);
    }
}

function recordImportBindings(state: ScanState, node: ts.ImportDeclaration): void {
    const clause = node.importClause;
    if (clause === undefined || clause.isTypeOnly) {
        return;
    }
    const fromNodeModule = isNodeModuleSpecifier(node.moduleSpecifier);
    if (clause.name !== undefined) {
        currentScope(state).set(clause.name.text, 'other');
    }
    const named = clause.namedBindings;
    if (named === undefined) {
        return;
    }
    if (ts.isNamespaceImport(named)) {
        currentScope(state).set(named.name.text, fromNodeModule ? 'moduleNamespace' : 'other');
        return;
    }
    for (const element of named.elements) {
        if (element.isTypeOnly) {
            continue;
        }
        const importedName = element.propertyName?.text ?? element.name.text;
        const kind: BindingKind = fromNodeModule && importedName === 'createRequire' ? 'createRequire' : 'other';
        currentScope(state).set(element.name.text, kind);
    }
}

function checkCallExpression(state: ScanState, node: ts.CallExpression): void {
    const firstArg = node.arguments[0];
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (firstArg !== undefined && !isStaticModuleSpecifier(firstArg)) {
            state.shapes.add(COMPUTED_IMPORT_SHAPE);
        }
        return;
    }
    if (firstArg === undefined || isStaticModuleSpecifier(firstArg)) {
        return;
    }
    const callee = unwrapExpression(node.expression);
    if (ts.isCallExpression(callee) && classifyLoader(state, callee.expression) === 'createRequire') {
        state.shapes.add(COMPUTED_CREATE_REQUIRE_SHAPE);
        return;
    }
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'resolve') {
        const base = unwrapExpression(callee.expression);
        if (ts.isCallExpression(base) && classifyLoader(state, base.expression) === 'createRequire') {
            state.shapes.add(COMPUTED_CREATE_REQUIRE_SHAPE);
            return;
        }
        if (classifyLoader(state, callee.expression) === 'require') {
            state.shapes.add(COMPUTED_REQUIRE_SHAPE);
        }
        return;
    }
    if (classifyLoader(state, callee) === 'require') {
        state.shapes.add(COMPUTED_REQUIRE_SHAPE);
    }
}

function isFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclarationBase {
    return (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isConstructorDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node)
    );
}

function visitInNewScope(state: ScanState, node: ts.Node, seed?: () => void): void {
    state.scopes.push(new Map());
    try {
        seed?.();
        ts.forEachChild(node, (child) => visitNode(state, child));
    } finally {
        state.scopes.pop();
    }
}

function visitFunctionLike(state: ScanState, node: ts.FunctionLikeDeclarationBase): void {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
        currentScope(state).set(node.name.text, 'other');
    }
    visitInNewScope(state, node, () => {
        if (ts.isFunctionExpression(node) && node.name !== undefined) {
            currentScope(state).set(node.name.text, 'other');
        }
        for (const parameter of node.parameters) {
            bindPattern(state, parameter.name, parameter.initializer);
        }
    });
}

function isClassExtendsHeritage(node: ts.Node): node is ts.ExpressionWithTypeArguments {
    return (
        ts.isExpressionWithTypeArguments(node) &&
        ts.isHeritageClause(node.parent) &&
        node.parent.token === ts.SyntaxKind.ExtendsKeyword &&
        ts.isClassLike(node.parent.parent)
    );
}

function visitNode(state: ScanState, node: ts.Node): void {
    if (isClassExtendsHeritage(node)) {
        visitNode(state, node.expression);
        return;
    }
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
        return;
    }
    if (ts.isImportDeclaration(node)) {
        recordImportBindings(state, node);
        return;
    }
    if (ts.isVariableDeclaration(node)) {
        if (node.initializer !== undefined) {
            visitNode(state, node.initializer);
        }
        bindPattern(state, node.name, node.initializer);
        return;
    }
    if (isFunctionLike(node)) {
        visitFunctionLike(state, node);
        return;
    }
    if (ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) {
        if (node.name !== undefined) {
            currentScope(state).set(node.name.text, 'other');
        }
    }
    if (ts.isBlock(node) || ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
        visitInNewScope(state, node);
        return;
    }
    if (ts.isCatchClause(node)) {
        visitInNewScope(state, node, () => {
            if (node.variableDeclaration !== undefined) {
                bindPattern(state, node.variableDeclaration.name);
            }
        });
        return;
    }
    if (ts.isCallExpression(node)) {
        checkCallExpression(state, node);
    }
    ts.forEachChild(node, (child) => visitNode(state, child));
}

export function findComputedDynamicSpecifiers(source: string, fileName = 'source.ts'): string[] {
    const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const state: ScanState = { shapes: new Set(), scopes: [new Map<string, BindingKind>()] };
    for (const statement of sourceFile.statements) {
        if (ts.isImportDeclaration(statement)) {
            recordImportBindings(state, statement);
        }
    }
    visitNode(state, sourceFile);
    return [...state.shapes];
}

function staticModuleSpecifierText(expr: ts.Expression): string | undefined {
    let current = expr;
    for (;;) {
        if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current)) {
            current = current.expression;
            continue;
        }
        if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)) {
            return current.text;
        }
        return undefined;
    }
}

function isImportMetaResolve(expr: ts.Expression): boolean {
    const inner = unwrapExpression(expr);
    if (!ts.isPropertyAccessExpression(inner) || inner.name.text !== 'resolve') {
        return false;
    }
    const base = unwrapExpression(inner.expression);
    return ts.isMetaProperty(base) && base.keywordToken === ts.SyntaxKind.ImportKeyword && base.name.text === 'meta';
}

function isStaticLoaderCall(node: ts.CallExpression): boolean {
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword || isImportMetaResolve(node.expression)) {
        return true;
    }
    const callee = unwrapExpression(node.expression);
    if (ts.isIdentifier(callee) && callee.text === 'require') {
        return true;
    }
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'resolve') {
        const base = unwrapExpression(callee.expression);
        if (ts.isIdentifier(base) && base.text === 'require') {
            return true;
        }
        if (ts.isCallExpression(base)) {
            const innerCallee = unwrapExpression(base.expression);
            return ts.isIdentifier(innerCallee) && innerCallee.text === 'createRequire';
        }
    }
    if (ts.isCallExpression(callee)) {
        const innerCallee = unwrapExpression(callee.expression);
        return ts.isIdentifier(innerCallee) && innerCallee.text === 'createRequire';
    }
    return false;
}

export function findStaticModuleSpecifiers(source: string, fileName = 'source.ts'): string[] {
    const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const specifiers = new Set<string>();

    const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
            specifiers.add(node.moduleSpecifier.text);
        } else if (
            ts.isExportDeclaration(node) &&
            node.moduleSpecifier !== undefined &&
            ts.isStringLiteral(node.moduleSpecifier)
        ) {
            specifiers.add(node.moduleSpecifier.text);
        } else if (
            ts.isImportEqualsDeclaration(node) &&
            ts.isExternalModuleReference(node.moduleReference) &&
            ts.isStringLiteral(node.moduleReference.expression)
        ) {
            specifiers.add(node.moduleReference.expression.text);
        } else if (ts.isCallExpression(node) && isStaticLoaderCall(node)) {
            const firstArg = node.arguments[0];
            const text = firstArg === undefined ? undefined : staticModuleSpecifierText(firstArg);
            if (text !== undefined) {
                specifiers.add(text);
            }
        }
        ts.forEachChild(node, visit);
    };

    visit(sourceFile);
    return [...specifiers];
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isRegularRepoFile(rootResolved: string, rel: string): boolean {
    const segments = rel.split(sep);
    let current = rootResolved;
    for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index];
        if (segment === undefined || segment.length === 0) {
            return false;
        }
        current = resolve(current, segment);
        try {
            const stat = lstatSync(current);
            if (index === segments.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
                return false;
            }
        } catch {
            return false;
        }
    }
    return true;
}

function createSourceReader(repositoryRoot: string): (relativePath: string) => string | undefined {
    const rootResolved = resolve(repositoryRoot);
    return (relativePath: string): string | undefined => {
        const fullPath = resolve(rootResolved, relativePath);
        const rel = relative(rootResolved, fullPath);
        if (rel === '' || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
            return undefined;
        }
        return isRegularRepoFile(rootResolved, rel) ? readFileSync(fullPath, 'utf8') : undefined;
    };
}

function loadTrustedCommandManifest(
    readSource: (relativePath: string) => string | undefined
): ReturnType<typeof parseTrustedCommandClosures> {
    const manifestSource = readSource(TRUSTED_COMMAND_CLOSURES_PATH);
    if (manifestSource === undefined) {
        throw new Error(
            `Trusted snapshot closure check failed:\n${TRUSTED_COMMAND_CLOSURES_PATH}: cannot read manifest`
        );
    }
    try {
        const parsed: unknown = JSON.parse(manifestSource);
        return parseTrustedCommandClosures(parsed);
    } catch (error: unknown) {
        throw new Error(
            `Trusted snapshot closure check failed:\n${TRUSTED_COMMAND_CLOSURES_PATH}: ${errorMessage(error)}`,
            { cause: error }
        );
    }
}

function diffClosureSets(
    scope: string,
    expectedSet: ReadonlySet<string>,
    declaredSet: ReadonlySet<string>,
    manifestTarget: string,
    violations: string[]
): void {
    for (const path of [...expectedSet].sort()) {
        if (!declaredSet.has(path)) {
            violations.push(`${scope}: reaches ${path}, which is missing from ${manifestTarget}`);
        }
    }
    for (const path of [...declaredSet].sort()) {
        if (!expectedSet.has(path)) {
            violations.push(`${scope}: declares ${path} in ${manifestTarget}, which is not reached by its imports`);
        }
    }
}

function walkClosure(
    entry: string,
    scope: string,
    readSource: (relativePath: string) => string | undefined,
    violations: string[]
): ReadonlySet<string> | undefined {
    try {
        return trustedLocalImportClosure(entry, readSource);
    } catch (error: unknown) {
        violations.push(`${scope}: ${errorMessage(error)}`);
        return undefined;
    }
}

function recordPaths(paths: Iterable<string>, primary: Set<string>, secondary?: Set<string>): void {
    for (const path of paths) {
        primary.add(path);
        secondary?.add(path);
    }
}

function collectFoundationFiles(
    runtimeFiles: readonly string[],
    readSource: (relativePath: string) => string | undefined,
    files: Set<string>,
    violations: string[]
): Set<string> {
    const foundationFiles = new Set<string>();
    files.add(BOOTSTRAP_PATH);
    recordPaths(runtimeFiles, files);
    const bootstrapReached = walkClosure(BOOTSTRAP_PATH, 'launcher', readSource, violations);
    if (bootstrapReached !== undefined) {
        recordPaths(bootstrapReached, foundationFiles, files);
    }
    const runtimeReached = walkClosure(TRUSTED_RUNTIME_ENTRY_PATH, 'launcher', readSource, violations);
    if (runtimeReached === undefined) {
        recordPaths(runtimeFiles, foundationFiles);
        return foundationFiles;
    }
    recordPaths(runtimeReached, foundationFiles, files);
    const target = `launcher.runtimeFiles in ${TRUSTED_COMMAND_CLOSURES_PATH}`;
    diffClosureSets('launcher', runtimeReached, new Set(runtimeFiles), target, violations);
    return foundationFiles;
}

function checkCommandClosureParity(
    command: TrustedGithubWriteCommand,
    manifest: ReturnType<typeof parseTrustedCommandClosures>,
    foundationFiles: ReadonlySet<string>,
    readSource: (relativePath: string) => string | undefined,
    files: Set<string>,
    violations: string[]
): void {
    const declaredSet = new Set(manifest.dependencyGraphs[command]);
    recordPaths(declaredSet, files);
    const reached = walkClosure(manifest.entries[command].path, command, readSource, violations);
    if (reached === undefined) {
        return;
    }
    const expectedSet = new Set<string>(foundationFiles);
    recordPaths(reached, expectedSet, files);
    diffClosureSets(command, expectedSet, declaredSet, TRUSTED_COMMAND_CLOSURES_PATH, violations);
}

function checkSourceFileImports(path: string, source: string, violations: string[]): void {
    for (const dependency of localModuleDependencies(path, source)) {
        if (dependency === BOOTSTRAP_PATH) {
            violations.push(`${path}: imports ${BOOTSTRAP_PATH}, which the trusted snapshot never executes`);
        }
    }
    for (const specifier of bareModuleSpecifiers(source)) {
        if (!(path === BOOTSTRAP_PATH && specifier === LOADER_EXEMPT_SPECIFIER)) {
            violations.push(`${path}: imports ${specifier}, which does not resolve in the trusted snapshot`);
        }
    }
    for (const shape of findComputedDynamicSpecifiers(source, path)) {
        violations.push(
            `${path}: loads a module through a computed ${shape} specifier, which the trusted snapshot cannot resolve`
        );
    }
    const scannedSpecifiers = new Set(snapshotImportSpecifiers(source));
    for (const specifier of findStaticModuleSpecifiers(source, path)) {
        if (!scannedSpecifiers.has(specifier)) {
            violations.push(
                `${path}: static specifier "${specifier}" found by TypeScript AST was missed by snapshotImportSpecifiers`
            );
        }
    }
}

export function checkTrustedSnapshotClosures(repositoryRoot: string): void {
    const readSource = createSourceReader(repositoryRoot);
    const manifest = loadTrustedCommandManifest(readSource);
    const violations: string[] = [];
    const files = new Set<string>();
    const foundationFiles = collectFoundationFiles(manifest.runtimeFiles, readSource, files, violations);

    for (const command of (Object.keys(manifest.entries) as TrustedGithubWriteCommand[]).sort()) {
        checkCommandClosureParity(command, manifest, foundationFiles, readSource, files, violations);
    }

    for (const path of [...files].sort()) {
        const source = readSource(path);
        if (source === undefined) {
            violations.push(`${path}: cannot read source`);
            continue;
        }
        checkSourceFileImports(path, source, violations);
    }

    if (violations.length > 0) {
        throw new Error(`Trusted snapshot closure check failed:\n${violations.join('\n')}`);
    }
}

function main(): number {
    const repositoryRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
    checkTrustedSnapshotClosures(repositoryRoot);
    return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
    try {
        process.exit(main());
    } catch (error: unknown) {
        console.error(error instanceof Error ? error.message : error);
        process.exit(1);
    }
}
