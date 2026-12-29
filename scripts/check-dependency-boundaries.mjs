#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, lstatSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    WARNING_CENSUS_PATH,
    classifyWarningRows,
    collectWarningReferences,
    judgeWarningCensus,
    parseWarningCensus,
    selectWarningReferenceSources,
    warningCensusText,
} from './boundaries/dependency-warning-census.mjs';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const {
    MODEL_PATH_PREFIX,
    MODEL_SUPPORT_BARREL_PATH,
    MODEL_TEST_SUPPORT_PATH,
    SOURCE_FILE_RE,
    SPEC_FILE_RE,
} = require('./boundaries/dependency-cruiser.shared.cjs');

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ruleName = 'components-no-usecase-transitively';
const useCasesPath = /\/useCases\//;
const leafComponentPath = /(^src\/components\/|\/presentations\/components\/)/;
const sourceFilePath = new RegExp(SOURCE_FILE_RE, 'i');
const moduleRootRepositoryPath = /^src\/modules\/[^/]+\/repositories(?:\/|$)/;
const desktopBridgeModulePath = /(?:^|\/)utils\/desktopBridge(?:\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx))?$/i;
const commonJsRuntimeNames = new Set(['exports', 'module', 'require']);
const globalObjectNames = new Set(['global', 'globalThis', 'self', 'window']);
const commonJsSurfaceReason = 'CommonJS module, exports, and require are not available under src';

export const gates = {
    main: {
        baseline: null,
    },
    contractReexports: {
        baseline: '.dependency-cruiser-known-violations-contract-reexports.json',
        static: true,
    },
    workerSpawns: {
        baseline: null,
        static: true,
    },
    reachability: {
        baseline: null,
        config: 'scripts/boundaries/dependency-cruiser.reachability.cjs',
        causal: true,
    },
    types: {
        baseline: null,
        config: 'scripts/boundaries/dependency-cruiser.types.cjs',
    },
    tests: {
        baseline: null,
        config: 'scripts/boundaries/dependency-cruiser.tests.cjs',
        roots: ['src', 'tests', 'scripts/__tests__'],
    },
};

function viaName(step) {
    if (typeof step === 'string') {
        return step;
    }
    return step?.name ?? '';
}

function isLeafComponent(filePath) {
    return leafComponentPath.test(filePath);
}

function causalEdge(violation) {
    const path = [violation.from, ...(violation.via ?? []).map(viaName), violation.to].filter(Boolean);
    let lastLeaf = isLeafComponent(violation.from) ? violation.from : null;
    let firstUseCase = null;

    for (const filePath of path) {
        if (useCasesPath.test(filePath)) {
            firstUseCase = filePath;
            break;
        }
        if (isLeafComponent(filePath)) {
            lastLeaf = filePath;
        }
    }

    return {
        type: 'reachability-causal',
        from: lastLeaf ?? violation.from,
        to: firstUseCase ?? violation.to,
        rule: {
            severity: 'error',
            name: ruleName,
        },
    };
}

function canonicalStep(step) {
    if (typeof step === 'string') {
        return { name: step, dependencyTypes: [] };
    }
    return {
        name: step?.name ?? '',
        dependencyTypes: [...(step?.dependencyTypes ?? [])].sort(),
    };
}

function canonicalRow(row) {
    const normalized = {
        type: row.type,
        from: row.from,
        to: row.to,
        rule: {
            severity: row.rule?.severity,
            name: row.rule?.name ?? row.rule,
        },
    };

    if (row.members) {
        normalized.members = [...row.members].sort();
    }
    if (row.cycle) {
        normalized.cycle = row.cycle.map(canonicalStep).sort((left, right) => left.name.localeCompare(right.name));
    }
    if (row.via) {
        normalized.via = row.via.map(canonicalStep);
    }

    return normalized;
}

function keyOf(row) {
    return JSON.stringify(canonicalRow(row));
}

function sortRows(rows) {
    return [...rows].sort((left, right) => keyOf(left).localeCompare(keyOf(right)));
}

export function compareRows({ current, known }) {
    const currentKeys = new Set(current.map(keyOf));
    const knownKeys = new Set(known.map(keyOf));
    return {
        novel: current.filter((row) => !knownKeys.has(keyOf(row))),
        stale: known.filter((row) => !currentKeys.has(keyOf(row))),
    };
}

export function collectCausalEdges(cruise) {
    const causalByKey = new Map();
    const violations = (cruise.summary?.violations ?? []).filter(
        (entry) => (entry.rule?.name ?? entry.rule) === ruleName
    );

    for (const violation of violations) {
        const edge = causalEdge(violation);
        causalByKey.set(keyOf(edge), edge);
    }

    for (const module of cruise.modules ?? []) {
        if (!isLeafComponent(module.source ?? '')) {
            continue;
        }
        for (const dependency of module.dependencies ?? []) {
            if (!useCasesPath.test(dependency.resolved ?? '')) {
                continue;
            }
            const edge = {
                type: 'reachability-causal',
                from: module.source,
                to: dependency.resolved,
                rule: {
                    severity: 'error',
                    name: ruleName,
                },
            };
            causalByKey.set(keyOf(edge), edge);
        }
    }

    return sortRows(causalByKey.values());
}

export function findMixedTypeValueExports(sourceText, fileName = 'index.ts') {
    const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    return findMixedTypeValueExportsInSourceFile(sourceFile, fileName);
}

function findMixedTypeValueExportsInSourceFile(sourceFile, fileName) {
    const findings = [];

    for (const statement of sourceFile.statements) {
        if (!ts.isExportDeclaration(statement) || !statement.exportClause) {
            continue;
        }
        if (!ts.isNamedExports(statement.exportClause)) {
            continue;
        }

        const specifiers = statement.exportClause.elements;
        const hasType = specifiers.some((specifier) => specifier.isTypeOnly);
        const hasValue = specifiers.some((specifier) => !specifier.isTypeOnly);
        if (hasType && hasValue) {
            const { line } = sourceFile.getLineAndCharacterOfPosition(statement.getStart(sourceFile));
            findings.push({ file: fileName, line: line + 1 });
        }
    }

    return findings;
}

function toPosixPath(filePath) {
    return filePath.replaceAll('\\', '/');
}

export function isModuleRootIndex(filePath) {
    const match = /^src\/modules\/[^/]+\/([^/]+)$/.exec(toPosixPath(filePath));
    if (!match) {
        return false;
    }

    return /^index(?:\.(?:js|mjs|cjs|jsx|tsx)|\.(?:d\.)?(?:ts|mts|cts))$/i.test(match[1]);
}

export function isUseCaseBarrel(filePath) {
    return /\/useCases\/index\.ts$/.test(toPosixPath(filePath));
}

const modelPathPrefix = new RegExp(MODEL_PATH_PREFIX);
const modelTestSupportPath = new RegExp(MODEL_TEST_SUPPORT_PATH);
const modelSupportBarrelPath = new RegExp(MODEL_SUPPORT_BARREL_PATH);

function comparePaths(left, right) {
    if (left < right) {
        return -1;
    }
    if (left > right) {
        return 1;
    }
    return 0;
}

export function findModelCasingFindings(filePaths) {
    return [...filePaths]
        .map(toPosixPath)
        .filter((filePath) => {
            const prefixMatch = modelPathPrefix.exec(filePath);
            if (!prefixMatch) {
                return false;
            }
            if (modelTestSupportPath.test(filePath) || modelSupportBarrelPath.test(filePath)) {
                return false;
            }

            const modelPathSegments = filePath.slice(prefixMatch[0].length).split('/');
            return modelPathSegments.some((segment) => !/^[A-Z]/.test(segment));
        })
        .sort(comparePaths)
        .map((file) => ({
            file,
            line: 1,
            reason: 'model directory and file segments must start with an uppercase letter',
        }));
}

function moduleSpecifierText(node) {
    if (!node) {
        return null;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        return node.text;
    }
    return null;
}

function tauriVendorModule(moduleSpecifier) {
    const normalizedSpecifier = moduleSpecifier.replaceAll('\\', '/');
    if (normalizedSpecifier.startsWith('@tauri-apps/')) {
        return normalizedSpecifier;
    }
    if (desktopBridgeModulePath.test(normalizedSpecifier)) {
        return normalizedSpecifier;
    }
    return null;
}

function entityNameRoot(entityName) {
    if (ts.isIdentifier(entityName)) {
        return entityName;
    }
    if (ts.isQualifiedName(entityName) || ts.isPropertyAccessExpression(entityName)) {
        return entityNameRoot(entityName.expression ?? entityName.left);
    }
    return null;
}

function normalizeFileName(filePath) {
    return toPosixPath(resolve(filePath));
}

function repositoryRelativePath(repositoryRoot, filePath) {
    const relativePath = toPosixPath(relative(repositoryRoot, filePath));
    return relativePath.startsWith('../') || relativePath === '..' ? null : relativePath;
}

function isRepositorySourceFile(repositoryRoot, filePath) {
    const relativePath = repositoryRelativePath(repositoryRoot, filePath);
    return Boolean(relativePath && moduleRootRepositoryPath.test(relativePath) && sourceFilePath.test(relativePath));
}

function hasModifier(node, kind) {
    return (node.modifiers ?? []).some((modifier) => modifier.kind === kind);
}

function isNamedDeclaration(node) {
    return (
        (ts.isClassDeclaration(node) ||
            ts.isEnumDeclaration(node) ||
            ts.isFunctionDeclaration(node) ||
            ts.isInterfaceDeclaration(node) ||
            ts.isTypeAliasDeclaration(node) ||
            ts.isModuleDeclaration(node)) &&
        Boolean(node.name)
    );
}

function isPrivateMember(member) {
    if (member.name && ts.isPrivateIdentifier(member.name)) {
        return true;
    }
    return (member.modifiers ?? []).some(
        (modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword || modifier.kind === ts.SyntaxKind.ProtectedKeyword
    );
}

// Anchored to a package's own lib directory. A repository file that happens to be named
// `lib.something.d.ts` is project code, and the type walk skips whole categories of member for a
// library type — misfiling one project file here makes it invisible.
function isTypeScriptLibraryFile(fileName) {
    const posixPath = toPosixPath(fileName);
    return /\/typescript\/lib\//.test(posixPath) || /\/node_modules\/.*\/lib\.[^/]+\.d\.ts$/.test(posixPath);
}

function isExternalDeclarationFile(fileName) {
    return /\/node_modules\//.test(toPosixPath(fileName));
}

function bindingIdentifiers(name) {
    if (!name) {
        return [];
    }
    if (ts.isIdentifier(name)) {
        return [name];
    }
    if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
        return name.elements.flatMap((element) =>
            ts.isBindingElement(element) ? bindingIdentifiers(element.name) : []
        );
    }
    return [];
}

function symbolAtLocation(context, identifier) {
    try {
        return context.checker.getSymbolAtLocation(identifier) ?? null;
    } catch {
        return null;
    }
}

// In `{ exports }` the identifier resolves to the property it declares, not to the value it reads,
// so ask the checker for the value symbol before deciding the name is a local.
function referencedSymbol(context, node) {
    if (ts.isShorthandPropertyAssignment(node.parent)) {
        try {
            return context.checker.getShorthandAssignmentValueSymbol(node.parent) ?? null;
        } catch {
            return symbolAtLocation(context, node);
        }
    }
    return symbolAtLocation(context, node);
}

// A `declare const require` emits nothing and binds the name to the ambient CommonJS runtime, so it
// is the thing being refused rather than a local that shadows it. Only a declaration this file
// actually emits — an import, a parameter, a binding, a member — means the identifier is something
// else.
function shadowsCommonJsRuntime(sourceFile, declaration) {
    return (
        declaration.getSourceFile() === sourceFile &&
        ts.isDeclaration(declaration) &&
        (declaration.flags & ts.NodeFlags.Ambient) === 0
    );
}

// A CommonJS runtime name that resolves to nothing, or to a declaration outside this file, is the
// ambient one.
function isAmbientIdentifier(context, sourceFile, node) {
    const symbol = referencedSymbol(context, node);
    return !(symbol?.declarations ?? []).some((declaration) => shadowsCommonJsRuntime(sourceFile, declaration));
}

// A declaration's own name introduces the identifier instead of reading it, so `interface Options {
// module: string }` and `const exports = instance.exports` are both clean at the name itself. This
// is what keeps an ambient `.d.ts` from reporting the very names it declares.
function isDeclarationNamePosition(node) {
    const { parent } = node;
    // A shorthand `{ exports }` is the one declaration name that is also a read of the value, which
    // is why `referencedSymbol` asks the checker for that value rather than for the property.
    if (ts.isShorthandPropertyAssignment(parent)) {
        return false;
    }
    // `const { module: lease } = value`, `import { module as synth }` and `export { module as synth }`
    // name a member of some other object or module, so they can never reach the ambient runtime. The
    // renamed spelling is the one an audio tree reaches for, because `module` alone reads badly.
    if (
        (ts.isBindingElement(parent) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) &&
        parent.propertyName === node
    ) {
        return true;
    }
    return ts.isDeclaration(parent) && parent.name === node;
}

function isGlobalObjectReference(expression) {
    return ts.isIdentifier(expression) && globalObjectNames.has(expression.text);
}

// `foo.module` and `Foo.exports` name a member of something else entirely — but `globalThis.require`
// is the CommonJS runtime itself, reached through the global object rather than by bare name.
function isMemberNamePosition(node) {
    const { parent } = node;
    if (ts.isPropertyAccessExpression(parent)) {
        return parent.name === node && !isGlobalObjectReference(parent.expression);
    }
    if (ts.isQualifiedName(parent)) {
        return parent.right === node;
    }
    return false;
}

// `src` is `"type": "module"` and contains no CommonJS: no `module.exports`, no `require`, and its
// only three `.js` files are ESM wasm-bindgen glue. Refusing the runtime names outright is a
// stronger guarantee than analysing what is done with them. The interpreter this replaced modelled
// export-object identity through aliases, destructuring, `Object.assign` and immediately-invoked
// functions so it could decide which mutations reached the public surface — and every shape it did
// not model passed as clean. A refusal models nothing, so writing the same mutation a different way
// does not evade it: `const own = module.exports` is reported at the alias, before there is any
// mutation to classify.
function findCommonJsSurfaceFindings({ checker, repositoryRoot, sourceFile }) {
    const context = { checker };
    const findings = new Map();
    const report = (node) => {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        const finding = {
            file: repositoryRelativePath(repositoryRoot, sourceFile.fileName),
            line: line + 1,
            reason: commonJsSurfaceReason,
        };
        findings.set(`${finding.file}:${finding.line}`, finding);
    };
    const visit = (node) => {
        // `import loader = require('node:path')` is the canonical TypeScript spelling and it holds no
        // `require` identifier at all: the parser turns the call into an external module reference,
        // so the identifier walk below can never see it.
        if (ts.isExternalModuleReference(node)) {
            report(node.parent);
        } else if (
            ts.isIdentifier(node) &&
            commonJsRuntimeNames.has(node.text) &&
            !isDeclarationNamePosition(node) &&
            !isMemberNamePosition(node) &&
            isAmbientIdentifier(context, sourceFile, node)
        ) {
            report(node);
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return [...findings.values()];
}

function createRepositoryTypeEnvironment(repositoryRoot) {
    const options = {
        allowJs: true,
        allowSyntheticDefaultImports: true,
        baseUrl: repositoryRoot,
        checkJs: true,
        esModuleInterop: true,
        jsx: ts.JsxEmit.Preserve,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        noEmit: true,
        paths: { '#/*': ['src/*'] },
        resolveJsonModule: true,
        skipLibCheck: true,
        strict: true,
        target: ts.ScriptTarget.ES2022,
        types: [],
    };
    const compilerHost = ts.createCompilerHost(options, true);
    return { compilerHost, options };
}

function createRepositoryTypeProgram(rootPaths, environment) {
    const program = ts.createProgram({
        host: environment.compilerHost,
        options: environment.options,
        rootNames: [...new Set(rootPaths.map(normalizeFileName))],
    });
    return { checker: program.getTypeChecker(), program };
}

function resolveRepositoryModuleSpecifier(moduleSpecifier, containingFile, options, moduleResolutionHost) {
    const isRelativeSpecifier = moduleSpecifier.startsWith('.');
    const basePath = isRelativeSpecifier ? resolve(dirname(normalizeFileName(containingFile)), moduleSpecifier) : null;
    if (basePath && sourceFilePath.test(toPosixPath(basePath)) && existsSync(basePath)) {
        return normalizeFileName(basePath);
    }
    try {
        const resolved = ts.resolveModuleName(
            moduleSpecifier,
            normalizeFileName(containingFile),
            options,
            moduleResolutionHost
        ).resolvedModule;
        if (resolved?.resolvedFileName) {
            return normalizeFileName(resolved.resolvedFileName);
        }
    } catch {
        // Fall through to the explicit source-extension probe below.
    }
    if (!isRelativeSpecifier || !basePath) {
        return null;
    }
    const candidates = [
        basePath,
        ...['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.d.ts'].map(
            (extension) => `${basePath}${extension}`
        ),
        ...['index.ts', 'index.tsx', 'index.mts', 'index.cts', 'index.js', 'index.jsx', 'index.mjs', 'index.cjs'].map(
            (entry) => resolve(basePath, entry)
        ),
    ];
    const existingPath = candidates.find((candidate) => existsSync(candidate));
    return existingPath ? normalizeFileName(existingPath) : null;
}

function collectConsumerTargets(sourceFile, resolveModuleSpecifier) {
    const targets = [];
    const addTarget = (moduleSpecifier, exportedName, all = false) => {
        const targetFile = moduleSpecifier ? resolveModuleSpecifier(moduleSpecifier, sourceFile.fileName) : null;
        if (targetFile) {
            targets.push({ all, exportedName, targetFile });
        }
    };
    const visit = (node) => {
        if (ts.isImportTypeNode(node)) {
            const moduleSpecifier = moduleSpecifierText(node.argument.literal);
            const memberName = node.qualifier ? entityNameRoot(node.qualifier)?.text : null;
            addTarget(moduleSpecifier, memberName ?? '*', !memberName);
        }
        if (
            ts.isCallExpression(node) &&
            node.expression.kind === ts.SyntaxKind.ImportKeyword &&
            node.arguments.length === 1
        ) {
            addTarget(moduleSpecifierText(node.arguments[0]), '*', true);
        }
        if (ts.isImportDeclaration(node) && node.importClause) {
            const moduleSpecifier = moduleSpecifierText(node.moduleSpecifier);
            if (node.importClause.name) {
                addTarget(moduleSpecifier, 'default');
            }
            const namedBindings = node.importClause.namedBindings;
            if (namedBindings && ts.isNamespaceImport(namedBindings)) {
                addTarget(moduleSpecifier, '*', true);
            } else if (namedBindings && ts.isNamedImports(namedBindings)) {
                for (const element of namedBindings.elements) {
                    addTarget(moduleSpecifier, (element.propertyName ?? element.name).text);
                }
            }
        }
        if (ts.isImportEqualsDeclaration(node)) {
            const moduleReference = node.moduleReference;
            const moduleSpecifier =
                ts.isExternalModuleReference(moduleReference) && moduleReference.expression
                    ? moduleSpecifierText(moduleReference.expression)
                    : null;
            addTarget(moduleSpecifier, '*', true);
        }
        if (ts.isExportDeclaration(node)) {
            const moduleSpecifier = moduleSpecifierText(node.moduleSpecifier);
            if (!node.exportClause || ts.isNamespaceExport(node.exportClause)) {
                addTarget(moduleSpecifier, '*', true);
            } else if (ts.isNamedExports(node.exportClause)) {
                for (const element of node.exportClause.elements) {
                    addTarget(moduleSpecifier, (element.propertyName ?? element.name).text);
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return targets;
}

function findRepositoryConsumerPaths(
    repositoryRoot,
    sourcePaths,
    sourceFilesByPath,
    checker,
    options,
    compilerHost,
    targetsByFile
) {
    const resolveModuleSpecifier = (moduleSpecifier, containingFile) =>
        resolveRepositoryModuleSpecifier(moduleSpecifier, containingFile, options, compilerHost);
    return sourcePaths.filter((filePath) => {
        if (isRepositorySourceFile(repositoryRoot, filePath)) {
            return false;
        }
        const sourceFile = sourceFilesByPath.get(normalizeFileName(filePath));
        if (!sourceFile) {
            return false;
        }
        const hasRepositoryImport = (sourceFile.imports ?? []).some((moduleReference) => {
            const targetFile = resolveModuleSpecifier(moduleReference.text, sourceFile.fileName);
            return targetFile && isRepositorySourceFile(repositoryRoot, targetFile);
        });
        if (!hasRepositoryImport && !/\b(?:import|require)\b/.test(sourceFile.text)) {
            return false;
        }
        const targets = collectConsumerTargets(sourceFile, resolveModuleSpecifier);
        const consumesRepository = targets.some(({ targetFile }) => isRepositorySourceFile(repositoryRoot, targetFile));
        if (consumesRepository) {
            targetsByFile.set(normalizeFileName(filePath), targets);
        }
        return consumesRepository;
    });
}

function addToSetMap(map, key, value) {
    if (!value) {
        return;
    }
    const values = map.get(key) ?? new Set();
    values.add(value);
    map.set(key, values);
}

function createRepositoryTypeContext(repositoryRoot, program, environment) {
    return {
        checker: program.getTypeChecker(),
        compilerHost: environment.compilerHost,
        declarationsByFile: new Map(),
        directVendorFiles: new Set(),
        moduleExportsByFile: new Map(),
        options: environment.options,
        programSourceFiles: new Map(
            program.getSourceFiles().map((sourceFile) => [normalizeFileName(sourceFile.fileName), sourceFile])
        ),
        recordsByFile: new Map(),
        repositoryRoot,
        vendorBindingsBySymbol: new Map(),
        vendorModulesByFile: new Map(),
    };
}

function addVendorBinding(context, binding, moduleSpecifier) {
    if (!binding || !moduleSpecifier) {
        return;
    }
    const symbol = symbolAtLocation(context, binding);
    if (symbol) {
        addToSetMap(context.vendorBindingsBySymbol, symbol, moduleSpecifier);
    }
}

function declarationForSymbol(context, sourceFile, node) {
    const symbol = symbolAtLocation(context, node);
    return (symbol && context.declarationsByFile.get(normalizeFileName(sourceFile.fileName))?.get(symbol)) ?? null;
}

function projectDeclarationsForReferencedSymbol(context, node) {
    const symbol = symbolAtLocation(context, node);
    if (!symbol) {
        return [];
    }
    const declarations = new Set();
    try {
        const referencedSymbol =
            symbol.flags & ts.SymbolFlags.Alias ? context.checker.getAliasedSymbol(symbol) : symbol;
        for (const declaration of referencedSymbol.declarations ?? []) {
            const fileName = declaration.getSourceFile?.().fileName ?? '';
            if (!isTypeScriptLibraryFile(fileName) && !isExternalDeclarationFile(fileName)) {
                declarations.add(declaration);
            }
        }
    } catch {
        // Unresolved aliases can still be followed through their import syntax below.
    }
    for (const declaration of symbol.declarations ?? []) {
        if (!ts.isImportSpecifier(declaration)) {
            continue;
        }
        const importDeclaration = declaration.parent.parent.parent;
        if (!ts.isImportDeclaration(importDeclaration)) {
            continue;
        }
        const moduleSpecifier = moduleSpecifierText(importDeclaration.moduleSpecifier);
        const targetFile = moduleSpecifier
            ? resolveRepositoryModuleSpecifier(
                  moduleSpecifier,
                  declaration.getSourceFile().fileName,
                  context.options,
                  context.compilerHost
              )
            : null;
        if (!targetFile || !isRepositorySourceFile(context.repositoryRoot, targetFile)) {
            continue;
        }
        const targetName = (declaration.propertyName ?? declaration.name).text;
        for (const record of recordsForName(context, targetFile, targetName)) {
            if (record.valueNode) {
                declarations.add(record.valueNode);
            }
        }
    }
    return [...declarations];
}

function vendorBindingsFor(context, binding) {
    const symbols = new Set([symbolAtLocation(context, binding)].filter(Boolean));
    if (ts.isIdentifier(binding) && ts.isShorthandPropertyAssignment(binding.parent)) {
        try {
            const valueSymbol = context.checker.getShorthandAssignmentValueSymbol(binding.parent);
            if (valueSymbol) {
                symbols.add(valueSymbol);
            }
        } catch {
            // The checker may not resolve shorthand values in malformed JavaScript.
        }
    }
    const modules = new Set();
    for (const symbol of symbols) {
        for (const moduleSpecifier of context.vendorBindingsBySymbol.get(symbol) ?? []) {
            modules.add(moduleSpecifier);
        }
    }
    return modules;
}

function registerVendorModule(context, moduleSpecifier, containingFile) {
    const vendorModule = tauriVendorModule(moduleSpecifier);
    if (vendorModule) {
        context.directVendorFiles.add(normalizeFileName(containingFile));
        const resolvedFile = resolveRepositoryModuleSpecifier(
            moduleSpecifier,
            containingFile,
            context.options,
            context.compilerHost
        );
        if (resolvedFile) {
            addToSetMap(context.vendorModulesByFile, resolvedFile, vendorModule);
        }
    }
    return vendorModule;
}

function collectSyntaxVendorModules(context, node, sourceFile, { includeImplementation = false } = {}) {
    const modules = new Set();
    const seenNodes = new Set();
    const sourceFileName = sourceFile.fileName;
    const addSyntaxModule = (moduleSpecifier) => {
        const vendorModule = registerVendorModule(context, moduleSpecifier, sourceFileName);
        if (vendorModule) {
            modules.add(vendorModule);
        }
    };
    const visitJSDoc = (current) => {
        for (const tag of ts.getJSDocTags(current)) {
            if (tag.typeExpression?.type) {
                visit(tag.typeExpression.type);
            }
        }
    };
    const visitParameter = (parameter) => {
        visitJSDoc(parameter);
        visit(parameter.type);
    };
    const visitSignature = (current) => {
        for (const typeParameter of current.typeParameters ?? []) {
            visit(typeParameter.constraint);
            visit(typeParameter.default);
        }
        for (const parameter of current.parameters ?? []) {
            visitParameter(parameter);
        }
        visit(current.type);
    };
    const visitPublicMember = (member) => {
        if (isPrivateMember(member)) {
            return;
        }
        if (ts.isPropertyDeclaration(member) || ts.isPropertySignature(member)) {
            visitJSDoc(member);
            visit(member.type);
            return;
        }
        visit(member);
    };
    const visit = (current) => {
        if (!current || seenNodes.has(current)) {
            return;
        }
        seenNodes.add(current);
        visitJSDoc(current);

        if (ts.isImportTypeNode(current)) {
            const moduleSpecifier = moduleSpecifierText(current.argument.literal);
            if (moduleSpecifier) {
                addSyntaxModule(moduleSpecifier);
            }
        }
        if (ts.isTypeReferenceNode(current)) {
            const rootName = entityNameRoot(current.typeName);
            if (rootName) {
                for (const moduleSpecifier of vendorBindingsFor(context, rootName)) {
                    modules.add(moduleSpecifier);
                }
                const declaration = declarationForSymbol(context, current.getSourceFile(), rootName);
                if (declaration) {
                    visit(declaration);
                }
                for (const aliasedDeclaration of projectDeclarationsForReferencedSymbol(context, rootName)) {
                    visit(aliasedDeclaration);
                }
            }
        }
        if (ts.isIdentifier(current)) {
            for (const moduleSpecifier of vendorBindingsFor(context, current)) {
                modules.add(moduleSpecifier);
            }
        }
        if (includeImplementation) {
            if (ts.isIdentifier(current)) {
                const declaration = declarationForSymbol(context, current.getSourceFile(), current);
                if (declaration && declaration !== current) {
                    visit(declaration);
                }
                for (const aliasedDeclaration of projectDeclarationsForReferencedSymbol(context, current)) {
                    visit(aliasedDeclaration);
                }
            }
            ts.forEachChild(current, visit);
            return;
        }
        if (ts.isVariableDeclaration(current)) {
            visit(current.type);
            const initializer = current.initializer;
            if (initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) {
                visit(initializer);
            } else if (
                initializer &&
                (ts.isAsExpression(initializer) ||
                    ts.isTypeAssertionExpression(initializer) ||
                    ts.isSatisfiesExpression(initializer))
            ) {
                visit(initializer.type);
                if (ts.isArrowFunction(initializer.expression) || ts.isFunctionExpression(initializer.expression)) {
                    visit(initializer.expression);
                }
            }
            return;
        }
        if (ts.isFunctionLike(current)) {
            visitSignature(current);
            return;
        }
        if (ts.isClassDeclaration(current) || ts.isClassExpression(current)) {
            for (const typeParameter of current.typeParameters ?? []) {
                visit(typeParameter.constraint);
                visit(typeParameter.default);
            }
            for (const heritageClause of current.heritageClauses ?? []) {
                visit(heritageClause);
            }
            for (const member of current.members) {
                visitPublicMember(member);
            }
            return;
        }
        ts.forEachChild(current, visit);
    };
    visit(node);
    return modules;
}

function registerImportMetadata(context, sourceFile, statement) {
    const sourceFileName = sourceFile.fileName;
    const moduleSpecifier = ts.isImportDeclaration(statement)
        ? moduleSpecifierText(statement.moduleSpecifier)
        : ts.isImportEqualsDeclaration(statement) &&
            ts.isExternalModuleReference(statement.moduleReference) &&
            statement.moduleReference.expression
          ? moduleSpecifierText(statement.moduleReference.expression)
          : null;
    const vendorModule = moduleSpecifier ? registerVendorModule(context, moduleSpecifier, sourceFileName) : null;
    if (!vendorModule) {
        return;
    }
    if (ts.isImportDeclaration(statement)) {
        const clause = statement.importClause;
        if (!clause) {
            return;
        }
        const namedBindings = clause.namedBindings;
        const bindingNodes = [
            clause.name,
            namedBindings && ts.isNamespaceImport(namedBindings) ? namedBindings.name : null,
            ...(namedBindings && ts.isNamedImports(namedBindings)
                ? namedBindings.elements.map((element) => element.name)
                : []),
        ].filter(Boolean);
        for (const binding of bindingNodes) {
            addVendorBinding(context, binding, vendorModule);
        }
        return;
    }
    addVendorBinding(context, statement.name, vendorModule);
}

function collectVendorMetadata(context, sourceFiles) {
    for (const sourceFile of sourceFiles) {
        const declarations = new Map();
        for (const statement of sourceFile.statements) {
            if (ts.isVariableStatement(statement)) {
                for (const declaration of statement.declarationList.declarations) {
                    for (const identifier of bindingIdentifiers(declaration.name)) {
                        const symbol = symbolAtLocation(context, identifier);
                        if (symbol) {
                            declarations.set(symbol, declaration);
                        }
                    }
                }
            } else if (isNamedDeclaration(statement)) {
                const symbol = symbolAtLocation(context, statement.name);
                if (symbol) {
                    declarations.set(symbol, statement);
                }
            }
            registerImportMetadata(context, sourceFile, statement);
        }
        context.declarationsByFile.set(normalizeFileName(sourceFile.fileName), declarations);
    }

    for (const sourceFile of sourceFiles) {
        const visit = (node) => {
            for (const tag of ts.getJSDocTags(node)) {
                if (tag.typeExpression?.type) {
                    collectSyntaxVendorModules(context, tag.typeExpression.type, sourceFile);
                }
            }
            if (ts.isExportDeclaration(node)) {
                const moduleSpecifier = moduleSpecifierText(node.moduleSpecifier);
                if (moduleSpecifier) {
                    registerVendorModule(context, moduleSpecifier, sourceFile.fileName);
                }
            } else if (ts.isImportTypeNode(node)) {
                const moduleSpecifier = moduleSpecifierText(node.argument.literal);
                if (moduleSpecifier) {
                    registerVendorModule(context, moduleSpecifier, sourceFile.fileName);
                }
            }
            if (ts.isVariableDeclaration(node)) {
                const modules = collectSyntaxVendorModules(context, node.initializer ?? node, sourceFile, {
                    includeImplementation: true,
                });
                for (const identifier of bindingIdentifiers(node.name)) {
                    for (const moduleSpecifier of modules) {
                        addVendorBinding(context, identifier, moduleSpecifier);
                    }
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(sourceFile);
    }
}

function vendorModulesForFile(context, fileName) {
    const normalizedFileName = normalizeFileName(fileName);
    const modules = new Set(context.vendorModulesByFile.get(normalizedFileName) ?? []);
    const relativePath = repositoryRelativePath(context.repositoryRoot, normalizedFileName);
    if (relativePath && desktopBridgeModulePath.test(relativePath)) {
        modules.add('#/utils/desktopBridge');
    }
    if (modules.size === 0) {
        const packageMatch = /(?:^|\/)node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(@tauri-apps\/[^/]+)/.exec(
            normalizedFileName
        );
        if (packageMatch) {
            modules.add(packageMatch[1]);
        }
    }
    return modules;
}

function addRepositoryRecord(context, sourceFile, record) {
    const fileName = normalizeFileName(sourceFile.fileName);
    const records = context.recordsByFile.get(fileName) ?? [];
    const completeRecord = { ...record, fileName, sourceFile };
    records.push(completeRecord);
    context.recordsByFile.set(fileName, records);
    return completeRecord;
}

function addDeclarationRecord(context, sourceFile, statement, declaration, exportedName) {
    return addRepositoryRecord(context, sourceFile, {
        diagnosticNode: statement,
        exportedName,
        symbolNode: declaration.name ?? declaration,
        valueNode: declaration,
    });
}

function collectExportRecords(context, sourceFile) {
    const resolveModuleSpecifier = (moduleSpecifier, containingFile) =>
        resolveRepositoryModuleSpecifier(moduleSpecifier, containingFile, context.options, context.compilerHost);

    for (const statement of sourceFile.statements) {
        if (ts.isExportDeclaration(statement)) {
            const moduleSpecifier = moduleSpecifierText(statement.moduleSpecifier);
            const targetFile = moduleSpecifier ? resolveModuleSpecifier(moduleSpecifier, sourceFile.fileName) : null;
            if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
                for (const specifier of statement.exportClause.elements) {
                    const localName = (specifier.propertyName ?? specifier.name).text;
                    addRepositoryRecord(context, sourceFile, {
                        diagnosticNode: statement,
                        exportedName: specifier.name.text,
                        moduleSpecifier: moduleSpecifier && tauriVendorModule(moduleSpecifier),
                        symbolNode: specifier.name,
                        targetFile,
                        targetName: moduleSpecifier ? localName : null,
                        valueNode: moduleSpecifier
                            ? specifier
                            : (declarationForSymbol(context, sourceFile, specifier.propertyName ?? specifier.name) ??
                              specifier),
                    });
                }
            } else if (statement.exportClause && ts.isNamespaceExport(statement.exportClause)) {
                addRepositoryRecord(context, sourceFile, {
                    diagnosticNode: statement,
                    exportedName: statement.exportClause.name.text,
                    moduleSpecifier: moduleSpecifier && tauriVendorModule(moduleSpecifier),
                    symbolNode: statement.exportClause.name,
                    targetFile,
                    targetName: '*',
                    valueNode: statement.exportClause,
                });
            } else if (moduleSpecifier) {
                addRepositoryRecord(context, sourceFile, {
                    diagnosticNode: statement,
                    exportedName: '*',
                    isStarExport: true,
                    moduleSpecifier: tauriVendorModule(moduleSpecifier),
                    targetFile,
                    targetName: '*',
                    valueNode: statement,
                });
            }
            continue;
        }
        if (ts.isExportAssignment(statement)) {
            addRepositoryRecord(context, sourceFile, {
                diagnosticNode: statement,
                exportedName: statement.isExportEquals ? 'export=' : 'default',
                symbolNode: statement.expression,
                valueNode: statement.expression,
            });
            continue;
        }
        if (hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
            const isDefault = hasModifier(statement, ts.SyntaxKind.DefaultKeyword);
            if (ts.isVariableStatement(statement)) {
                for (const declaration of statement.declarationList.declarations) {
                    for (const identifier of bindingIdentifiers(declaration.name)) {
                        addDeclarationRecord(
                            context,
                            sourceFile,
                            statement,
                            declaration,
                            isDefault ? 'default' : identifier.text
                        );
                    }
                }
            } else if (isNamedDeclaration(statement)) {
                addDeclarationRecord(
                    context,
                    sourceFile,
                    statement,
                    statement,
                    isDefault ? 'default' : statement.name.text
                );
            }
        }
    }
}

function moduleExportSymbols(context, fileName) {
    const normalizedFileName = normalizeFileName(fileName);
    if (context.moduleExportsByFile.has(normalizedFileName)) {
        return context.moduleExportsByFile.get(normalizedFileName);
    }
    const sourceFile = context.programSourceFiles.get(normalizedFileName);
    let symbols = [];
    if (sourceFile?.symbol) {
        try {
            symbols = context.checker.getExportsOfModule(sourceFile.symbol);
        } catch {
            symbols = [];
        }
    }
    context.moduleExportsByFile.set(normalizedFileName, symbols);
    return symbols;
}

function recordsForName(context, fileName, exportedName) {
    return (context.recordsByFile.get(normalizeFileName(fileName)) ?? []).filter(
        (record) => record.exportedName === exportedName
    );
}

function addStarProxyRecords(context) {
    for (const records of context.recordsByFile.values()) {
        for (const record of records.filter((candidate) => candidate.isStarExport && candidate.targetFile)) {
            const targetRecords = context.recordsByFile.get(record.targetFile) ?? [];
            const targetNames = new Set(
                targetRecords
                    .map((targetRecord) => targetRecord.exportedName)
                    .filter((name) => name && name !== '*' && name !== 'default')
            );
            for (const symbol of moduleExportSymbols(context, record.targetFile)) {
                if (symbol.name !== 'default') {
                    targetNames.add(symbol.name);
                }
            }
            for (const targetName of targetNames) {
                const targetSymbols = moduleExportSymbols(context, record.targetFile);
                records.push({
                    ...record,
                    exportedName: targetName,
                    targetName,
                    targetRecord: recordsForName(context, record.targetFile, targetName)[0] ?? {
                        fileName: record.targetFile,
                        sourceFile: context.programSourceFiles.get(record.targetFile),
                        exportedName: targetName,
                        symbol: targetSymbols.find((symbol) => symbol.name === targetName),
                    },
                });
            }
        }
    }
}

function symbolForRecord(context, record, seenRecords = new Set()) {
    if (!record || seenRecords.has(record)) {
        return null;
    }
    seenRecords.add(record);
    if (record.symbol) {
        return record.symbol;
    }
    if (record.targetRecord) {
        const targetSymbol = symbolForRecord(context, record.targetRecord, seenRecords);
        if (targetSymbol) {
            return targetSymbol;
        }
    }
    if (record.targetFile && record.targetName && record.targetName !== '*') {
        const targetSymbol = moduleExportSymbols(context, record.targetFile).find(
            (symbol) => symbol.name === record.targetName
        );
        if (targetSymbol) {
            return targetSymbol;
        }
    }
    const sourceFile = context.programSourceFiles.get(record.fileName);
    if (sourceFile?.symbol && record.exportedName !== '*' && record.exportedName !== 'export=') {
        const moduleSymbol = moduleExportSymbols(context, record.fileName).find(
            (symbol) => symbol.name === record.exportedName
        );
        if (moduleSymbol) {
            return moduleSymbol;
        }
    }
    if (record.symbolNode) {
        try {
            return context.checker.getSymbolAtLocation(record.symbolNode) ?? null;
        } catch {
            return null;
        }
    }
    return null;
}

function collectVendorModulesFromSymbol(context, symbol, sourceFileName, modules, seenSymbols, seenTypes) {
    if (!symbol || seenSymbols.has(symbol)) {
        return Boolean(symbol);
    }
    seenSymbols.add(symbol);
    let resolved = true;
    if (symbol.flags & ts.SymbolFlags.Alias) {
        try {
            const aliasedSymbol = context.checker.getAliasedSymbol(symbol);
            resolved = collectVendorModulesFromSymbol(
                context,
                aliasedSymbol,
                sourceFileName,
                modules,
                seenSymbols,
                seenTypes
            );
        } catch {
            resolved = false;
        }
    }
    const symbolSourceFile = symbol.declarations?.[0]?.getSourceFile?.();
    if (isTypeScriptLibraryFile(symbolSourceFile?.fileName ?? '')) {
        return resolved;
    }
    for (const declaration of symbol.declarations ?? []) {
        const declarationSourceFile = declaration.getSourceFile?.() ?? context.programSourceFiles.get(sourceFileName);
        for (const moduleSpecifier of collectSyntaxVendorModules(context, declaration, declarationSourceFile)) {
            modules.add(moduleSpecifier);
        }
        for (const moduleSpecifier of vendorModulesForFile(context, declarationSourceFile.fileName)) {
            modules.add(moduleSpecifier);
        }
    }
    const location =
        symbol.valueDeclaration ?? symbol.declarations?.[0] ?? context.programSourceFiles.get(sourceFileName);
    if (!location) {
        return false;
    }
    const typeResolved = collectTypeSafely(
        context,
        () => context.checker.getTypeOfSymbolAtLocation(symbol, location),
        location,
        modules,
        seenTypes,
        seenSymbols
    );
    let declaredTypeResolved = true;
    if (
        symbol.flags &
        (ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Interface | ts.SymbolFlags.Class | ts.SymbolFlags.TypeParameter)
    ) {
        declaredTypeResolved = collectTypeSafely(
            context,
            () => context.checker.getDeclaredTypeOfSymbol(symbol),
            location,
            modules,
            seenTypes,
            seenSymbols
        );
    }
    return resolved && typeResolved && declaredTypeResolved;
}

function collectTypeSafely(context, getType, location, modules, seenTypes, seenSymbols) {
    try {
        const type = getType();
        if (!type) {
            return false;
        }
        collectVendorModulesFromType(context, type, location, modules, seenTypes, seenSymbols);
        return !(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown));
    } catch {
        return false;
    }
}

function collectFactoryPublicType(context, record, modules, seenTypes, seenSymbols) {
    if (!record.valueNode || !ts.isVariableDeclaration(record.valueNode)) {
        return false;
    }
    const initializer = record.valueNode.initializer;
    if (!ts.isCallExpression(initializer) || initializer.arguments.length !== 1) {
        return false;
    }
    const [factoryArgument] = initializer.arguments;
    if (!ts.isFunctionLike(factoryArgument)) {
        return false;
    }
    return collectTypeSafely(
        context,
        () => context.checker.getTypeAtLocation(factoryArgument),
        factoryArgument,
        modules,
        seenTypes,
        seenSymbols
    );
}

function collectVendorModulesFromType(context, type, location, modules, seenTypes, seenSymbols) {
    if (!type || seenTypes.has(type)) {
        return;
    }
    seenTypes.add(type);
    const typeSourceFile = type.symbol?.declarations?.[0]?.getSourceFile?.();
    const isLibraryType = isTypeScriptLibraryFile(typeSourceFile?.fileName ?? '');
    const isExternalType = isExternalDeclarationFile(typeSourceFile?.fileName ?? '');
    const locationSourceFile = location.getSourceFile?.() ?? context.programSourceFiles.get(location.fileName);
    const locationFileName = locationSourceFile?.fileName ?? location.fileName;
    collectVendorModulesFromSymbol(context, type.symbol, locationFileName, modules, seenSymbols, seenTypes);
    collectVendorModulesFromSymbol(context, type.aliasSymbol, locationFileName, modules, seenSymbols, seenTypes);
    for (const nestedType of [
        ...(type.types ?? []),
        ...(type.typeArguments ?? []),
        ...(type.aliasTypeArguments ?? []),
        type.constraint,
        type.default,
    ].filter(Boolean)) {
        collectVendorModulesFromType(context, nestedType, location, modules, seenTypes, seenSymbols);
    }
    // A signature declared by a TypeScript lib type can only mention that declaration's own types
    // and the type arguments it was instantiated with, and those arguments are walked above — so
    // descending into `Uint8Array<ArrayBufferLike>`'s methods finds nothing new and costs
    // everything. A package in `node_modules` is different: its `.d.ts` can name a type from
    // another package, with no type-argument path to it, and the syntax pass never reads a file
    // outside `src`. Skipping those signatures would lose the only route to a Tauri type carried by
    // a third-party callable interface.
    if (!isLibraryType) {
        for (const signature of [...(type.getCallSignatures?.() ?? []), ...(type.getConstructSignatures?.() ?? [])]) {
            for (const parameter of signature.parameters) {
                const parameterLocation = parameter.valueDeclaration ?? location;
                collectTypeSafely(
                    context,
                    // Not the `AtLocation` variant: it mints a fresh Type object per call, which
                    // `seenTypes` — keyed on object identity — can never match, so a recursive or
                    // widely reused signature is walked again at every occurrence.
                    () => context.checker.getTypeOfSymbol(parameter),
                    parameterLocation,
                    modules,
                    seenTypes,
                    seenSymbols
                );
            }
            collectVendorModulesFromType(context, signature.getReturnType(), location, modules, seenTypes, seenSymbols);
            for (const typeParameter of signature.typeParameters ?? []) {
                collectVendorModulesFromSymbol(
                    context,
                    typeParameter,
                    locationFileName,
                    modules,
                    seenSymbols,
                    seenTypes
                );
            }
        }
    }
    if (!isLibraryType && !isExternalType) {
        for (const property of type.getProperties?.() ?? []) {
            const propertyLocation = property.valueDeclaration ?? property.declarations?.[0] ?? location;
            if (isPrivateMember(propertyLocation)) {
                continue;
            }
            collectTypeSafely(
                context,
                () => context.checker.getTypeOfSymbol(property),
                propertyLocation,
                modules,
                seenTypes,
                seenSymbols
            );
        }
    }
    if (!isLibraryType && !isExternalType && type.symbol?.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Interface)) {
        try {
            for (const baseType of context.checker.getBaseTypes(type) ?? []) {
                collectVendorModulesFromType(context, baseType, location, modules, seenTypes, seenSymbols);
            }
        } catch {
            // Not every class-like type has a base-type query.
        }
    }
}

function collectRecordVendorModules(context, record, seenRecords = new Set()) {
    if (!record || seenRecords.has(record)) {
        return new Set();
    }
    seenRecords.add(record);
    const modules = new Set(record.moduleSpecifier ? [record.moduleSpecifier] : []);
    const symbol = symbolForRecord(context, record);
    const seenSymbols = new Set();
    const seenTypes = new Set();
    let publicTypeResolved = false;
    if (symbol) {
        publicTypeResolved = collectVendorModulesFromSymbol(
            context,
            symbol,
            record.fileName,
            modules,
            seenSymbols,
            seenTypes
        );
    }
    if (!publicTypeResolved) {
        publicTypeResolved = collectFactoryPublicType(context, record, modules, seenTypes, seenSymbols);
    }
    for (const node of [record.valueNode, record.symbolNode]) {
        if (!node || (publicTypeResolved && ts.isIdentifier(node))) {
            continue;
        }
        if (!publicTypeResolved || ts.isExportAssignment(record.diagnosticNode)) {
            publicTypeResolved =
                collectTypeSafely(
                    context,
                    () => context.checker.getTypeAtLocation(node),
                    node,
                    modules,
                    seenTypes,
                    seenSymbols
                ) || publicTypeResolved;
        }
        const sourceFile = node.getSourceFile?.() ?? record.sourceFile;
        for (const moduleSpecifier of collectSyntaxVendorModules(context, node, sourceFile, {
            includeImplementation: !publicTypeResolved,
        })) {
            modules.add(moduleSpecifier);
        }
    }
    if (record.targetRecord) {
        for (const moduleSpecifier of collectRecordVendorModules(context, record.targetRecord, seenRecords)) {
            modules.add(moduleSpecifier);
        }
    }
    if (record.targetFile && record.targetName && record.targetName !== '*') {
        for (const targetRecord of recordsForName(context, record.targetFile, record.targetName)) {
            for (const moduleSpecifier of collectRecordVendorModules(context, targetRecord, seenRecords)) {
                modules.add(moduleSpecifier);
            }
        }
        for (const targetSymbol of moduleExportSymbols(context, record.targetFile).filter(
            (candidate) => candidate.name === record.targetName
        )) {
            collectVendorModulesFromSymbol(context, targetSymbol, record.targetFile, modules, seenSymbols, seenTypes);
        }
    }
    return modules;
}

function recordsForExport(context, fileName, exportedName, all = false) {
    const records = context.recordsByFile.get(normalizeFileName(fileName)) ?? [];
    if (all) {
        return records;
    }
    const exact = records.filter((record) => record.exportedName === exportedName);
    if (exact.length > 0) {
        return exact;
    }
    return records.filter((record) => record.exportedName === '*');
}

function collectRepositoryTauriTypeFindings(
    repositoryRoot,
    repositorySourcePaths,
    consumerTargetsByFile,
    program,
    environment
) {
    const context = createRepositoryTypeContext(repositoryRoot, program, environment);
    const sourceFiles = repositorySourcePaths
        .map((filePath) => context.programSourceFiles.get(normalizeFileName(filePath)))
        .filter(Boolean);
    collectVendorMetadata(context, sourceFiles);
    const resolveModuleSpecifier = (moduleSpecifier, containingFile) =>
        resolveRepositoryModuleSpecifier(moduleSpecifier, containingFile, context.options, context.compilerHost);
    const repositoryDependencies = new Map(
        sourceFiles.map((sourceFile) => [
            normalizeFileName(sourceFile.fileName),
            new Set(
                [...(sourceFile.imports ?? [])]
                    .map((moduleReference) => resolveModuleSpecifier(moduleReference.text, sourceFile.fileName))
                    .filter((targetFile) => targetFile && isRepositorySourceFile(repositoryRoot, targetFile))
                    .map(normalizeFileName)
            ),
        ])
    );
    const dependentsByDependency = new Map();
    for (const [sourceFileName, dependencies] of repositoryDependencies) {
        for (const dependency of dependencies) {
            addToSetMap(dependentsByDependency, dependency, sourceFileName);
        }
    }
    const vendorRelevantFiles = new Set();
    const relevanceQueue = [];
    for (const sourceFileName of context.directVendorFiles) {
        if (repositoryDependencies.has(sourceFileName)) {
            vendorRelevantFiles.add(sourceFileName);
            relevanceQueue.push(sourceFileName);
        }
    }
    for (let queueIndex = 0; queueIndex < relevanceQueue.length; queueIndex += 1) {
        const dependency = relevanceQueue[queueIndex];
        for (const dependent of dependentsByDependency.get(dependency) ?? []) {
            if (!vendorRelevantFiles.has(dependent)) {
                vendorRelevantFiles.add(dependent);
                relevanceQueue.push(dependent);
            }
        }
    }
    for (const sourceFile of sourceFiles) {
        if (isRepositorySourceFile(repositoryRoot, sourceFile.fileName)) {
            collectExportRecords(context, sourceFile);
        }
    }
    addStarProxyRecords(context);

    const crossingRecords = new Set();
    for (const targets of consumerTargetsByFile.values()) {
        for (const { all, exportedName, targetFile } of targets) {
            if (!targetFile || !isRepositorySourceFile(repositoryRoot, targetFile)) {
                continue;
            }
            const normalizedTargetFile = normalizeFileName(targetFile);
            if (!vendorRelevantFiles.has(normalizedTargetFile)) {
                continue;
            }
            for (const record of recordsForExport(context, normalizedTargetFile, exportedName, all)) {
                crossingRecords.add(record);
            }
        }
    }

    const findings = new Map();
    for (const record of crossingRecords) {
        for (const moduleSpecifier of collectRecordVendorModules(context, record)) {
            const { line } = record.sourceFile.getLineAndCharacterOfPosition(
                record.diagnosticNode.getStart(record.sourceFile)
            );
            const finding = {
                file: repositoryRelativePath(repositoryRoot, record.fileName),
                line: line + 1,
                reason: `repository public type surface exposes Tauri vendor type from ${moduleSpecifier}`,
            };
            findings.set(`${finding.file}:${finding.line}:${moduleSpecifier}`, finding);
        }
    }
    return [...findings.values()];
}

function walkFiles(directory, symlinkPaths = []) {
    const files = [];
    if (lstatSync(directory).isSymbolicLink()) {
        symlinkPaths.push(directory);
        return files;
    }

    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const entryPath = resolve(directory, entry.name);
        if (entry.isSymbolicLink()) {
            symlinkPaths.push(entryPath);
        } else if (entry.isDirectory()) {
            files.push(...walkFiles(entryPath, symlinkPaths));
        } else {
            files.push(entryPath);
        }
    }
    return files.sort(comparePaths);
}

// `walkFiles` records a symbolic link and does not follow it, so a linked source file or a linked
// directory keeps everything behind it out of every check below. Only the ones that hide source matter,
// which leaves documentation links (e.g. AGENTS.md, CLAUDE.md, GEMINI.md) alone across src.
function hidesSourceFromTheWalk(absolutePath, file) {
    if (sourceFilePath.test(file)) {
        return true;
    }
    try {
        return statSync(absolutePath).isDirectory();
    } catch {
        return false;
    }
}

// Contract folders are the only cross-module import surfaces, and a barrel may re-export only from
// its own folder. That scope lets a carrier file beside the barrel launder a private symbol: the
// barrel re-exports the carrier legally while the carrier re-exports models/repositories/transformers.
// Dependency edges cannot distinguish that laundering re-export from the legitimate internal imports
// contract-folder files carry, so the edge rules never see it — this guard reads the
// `export … from` syntax itself, anchored to the whole contract folder, not the barrel alone.
// The repository deliberately publishes specific model vocabulary through carrier files (each
// publication carries its own reason at the site), so the guard's rows go through the same
// exact-baseline comparison as every cruise: a hop is legal only once registered, and any
// unregistered hop — the laundering shape — fails the gate naming the edge.
const contractFolderPath = /^src\/modules\/[^/]+\/(?:useCases|events|stores|ports|presentations\/views)\//;
const privateSurfaceSegmentPath = /\/(models|repositories|transformers)\//;
const contractReexportRule = {
    severity: 'error',
    name: 'no-models-repos-transformers-in-contract-folders',
};
// A ports/ file holds a registered-port fill that only the composition root may reach (ADR 0075).
// Re-exported from any other production file, the fill could be relayed onto a contract barrel
// and reach every importer, so only the module's own ports/ folder and test helpers may re-export it.
const portsFolderPath = /^src\/modules\/[^/]+\/ports\//;
const testHelperPath = /\/(?:__tests__|testing)\//;
const portReexportRule = {
    severity: 'error',
    name: 'no-port-reexports-outside-ports',
};

function isReexportScanned(repoPath) {
    return contractFolderPath.test(repoPath) || !testHelperPath.test(repoPath);
}

function contractReexportRuleFor(repoPath, targetPath) {
    if (!targetPath?.startsWith('src/')) {
        return null;
    }
    if (privateSurfaceSegmentPath.test(targetPath)) {
        return contractFolderPath.test(repoPath) ? contractReexportRule : null;
    }
    if (
        portsFolderPath.test(targetPath) &&
        !sharesPortsFolder(repoPath, targetPath) &&
        !testHelperPath.test(repoPath)
    ) {
        return portReexportRule;
    }
    return null;
}

function sharesPortsFolder(repoPath, targetPath) {
    return repoPath.match(portsFolderPath)?.[0] === targetPath.match(portsFolderPath)?.[0];
}

function collectContractReexportRows({ files, repositoryRoot, sourceFilesByPath, options, compilerHost }) {
    const rowsByKey = new Map();
    for (const { absolutePath, repoPath } of files) {
        if (!isReexportScanned(repoPath)) {
            continue;
        }
        const sourceFile = sourceFilesByPath.get(normalizeFileName(absolutePath));
        if (!sourceFile) {
            continue;
        }
        // An `export { X }` without a module specifier re-exports whatever this file's import
        // declarations bound, so reading only specifier-carrying export declarations misses the
        // laundering spelling `import { X } from '../models/Foo'; export { X };`. This table binds
        // each local name to its importing module specifier so the visit below can run bound
        // re-exports through the same private-surface resolution as spelled ones.
        const importSpecifiersByLocalName = new Map();
        const visitImports = (node) => {
            if (ts.isImportDeclaration(node) && node.importClause) {
                const moduleSpecifier = moduleSpecifierText(node.moduleSpecifier);
                if (moduleSpecifier) {
                    const clause = node.importClause;
                    const namedBindings = clause.namedBindings;
                    const localNames = [
                        clause.name?.text,
                        namedBindings && ts.isNamespaceImport(namedBindings) ? namedBindings.name.text : null,
                        ...(namedBindings && ts.isNamedImports(namedBindings)
                            ? namedBindings.elements.map((element) => element.name.text)
                            : []),
                    ].filter(Boolean);
                    for (const localName of localNames) {
                        importSpecifiersByLocalName.set(localName, moduleSpecifier);
                    }
                }
            } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
                const moduleSpecifier = moduleSpecifierText(node.moduleReference.expression);
                if (moduleSpecifier) {
                    importSpecifiersByLocalName.set(node.name.text, moduleSpecifier);
                }
            }
            ts.forEachChild(node, visitImports);
        };
        visitImports(sourceFile);
        const privateRowBySpecifier = new Map();
        const privateRowForSpecifier = (moduleSpecifier) => {
            if (!privateRowBySpecifier.has(moduleSpecifier)) {
                const targetFile = resolveRepositoryModuleSpecifier(
                    moduleSpecifier,
                    sourceFile.fileName,
                    options,
                    compilerHost
                );
                const targetPath = targetFile ? toPosixPath(relative(repositoryRoot, targetFile)) : null;
                const rule = contractReexportRuleFor(repoPath, targetPath);
                privateRowBySpecifier.set(
                    moduleSpecifier,
                    rule ? { type: 'contract-reexport', from: repoPath, to: targetPath, rule } : null
                );
            }
            return privateRowBySpecifier.get(moduleSpecifier);
        };
        const addRow = (row) => {
            if (!row) {
                return;
            }
            // One file may re-export the same target on several statements (a value and a
            // type line); the register speaks in edges, so the duplicates collapse.
            rowsByKey.set(keyOf(row), row);
        };
        const visit = (node) => {
            if (ts.isExportDeclaration(node)) {
                const moduleSpecifier = moduleSpecifierText(node.moduleSpecifier);
                if (moduleSpecifier) {
                    addRow(privateRowForSpecifier(moduleSpecifier));
                } else if (node.exportClause && ts.isNamedExports(node.exportClause)) {
                    // `export { X }` and `export { X as Y }` re-export the symbol the file
                    // imported under the clause's local binding name.
                    for (const element of node.exportClause.elements) {
                        const importedSpecifier = importSpecifiersByLocalName.get(
                            (element.propertyName ?? element.name).text
                        );
                        if (importedSpecifier !== undefined) {
                            addRow(privateRowForSpecifier(importedSpecifier));
                        }
                    }
                }
            } else if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression)) {
                // `export default X` re-exports the imported symbol without a module specifier.
                const importedSpecifier = importSpecifiersByLocalName.get(node.expression.text);
                if (importedSpecifier !== undefined) {
                    addRow(privateRowForSpecifier(importedSpecifier));
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(sourceFile);
    }
    return [...rowsByKey.values()];
}

export function findContractReexportFindings(repositoryRoot = root) {
    const symlinkPaths = [];
    const allSourcePaths = walkFiles(resolve(repositoryRoot, 'src'), symlinkPaths);
    const files = allSourcePaths
        .filter((absolutePath) => /^src\/modules(?:\/|$)/.test(toPosixPath(relative(repositoryRoot, absolutePath))))
        .map((absolutePath) => ({
            absolutePath,
            repoPath: toPosixPath(relative(repositoryRoot, absolutePath)),
        }));
    const sourcePaths = allSourcePaths.filter((absolutePath) =>
        sourceFilePath.test(toPosixPath(relative(repositoryRoot, absolutePath)))
    );
    const environment = createRepositoryTypeEnvironment(repositoryRoot);
    const { program } = createRepositoryTypeProgram(sourcePaths, environment);
    const sourceFilesByPath = new Map(
        program.getSourceFiles().map((sourceFile) => [normalizeFileName(sourceFile.fileName), sourceFile])
    );
    return sortRows(
        collectContractReexportRows({
            files,
            repositoryRoot,
            sourceFilesByPath,
            options: environment.options,
            compilerHost: environment.compilerHost,
        })
    );
}

// Module tiers: `scripts/boundaries/dependency-cruiser.module-tiers.cjs` places every module in a tier and says which
// tiers it may depend on. File-level `no-circular` cannot see a cycle that runs through many modules,
// so this gate aggregates imports to module pairs and checks the pairs, not the files.
//
// The edge set is every import, re-export, dynamic `import()` and `import()` type from production
// code of one module into another. Type-only edges stay in: the issue that introduced this gate
// (#6059) measured that value-only edges give the same cycle, and a type edge still couples the
// modules' languages. Presentation code on either end is excluded because a presentation projection
// is a layer allowed to read widely, and tests, `testing/` helpers and specs are not shipped.
//
// The gate has no baseline file. Its only known rows are the manifest's `allowedCycles` and
// `acceptedTierEdges`, each carrying its reason, so an allowance is a reviewed manifest change and
// `--write-baseline` cannot bless a new cycle or edge.
const moduleTierManifestPath = 'scripts/boundaries/dependency-cruiser.module-tiers.cjs';
const moduleFilePath = /^src\/modules\/([^/]+)(?:\/(.*))?$/;
const specFilePath = new RegExp(SPEC_FILE_RE, 'i');
const nonProductionModuleSegment = /(?:^|\/)(?:__tests__|testing|presentations)\//;
const presentationModuleSegment = /(?:^|\/)presentations(?:\/|$)/;

function moduleLocation(repoPath) {
    const match = moduleFilePath.exec(repoPath);
    return match ? { module: match[1], innerPath: match[2] ?? '' } : null;
}

function isModuleEdgeOrigin(repoPath) {
    const location = moduleLocation(repoPath);
    return (
        location !== null &&
        sourceFilePath.test(repoPath) &&
        !specFilePath.test(repoPath) &&
        !nonProductionModuleSegment.test(location.innerPath)
    );
}

function moduleSpecifierRepoPath(moduleSpecifier, fromRepoPath) {
    if (moduleSpecifier.startsWith('#/')) {
        return `src/${moduleSpecifier.slice(2)}`;
    }
    if (moduleSpecifier.startsWith('.')) {
        return posix.normalize(posix.join(posix.dirname(fromRepoPath), moduleSpecifier));
    }
    return null;
}

function collectModuleSpecifiers(sourceFile) {
    const specifiers = [];
    const add = (literal) => {
        const text = moduleSpecifierText(literal);
        if (text !== null) {
            const { line } = sourceFile.getLineAndCharacterOfPosition(literal.getStart(sourceFile));
            specifiers.push({ text, line: line + 1 });
        }
    };
    const visit = (node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
            add(node.moduleSpecifier);
        } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
            add(node.moduleReference.expression);
        } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            add(node.arguments[0]);
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
            add(node.argument.literal);
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return specifiers;
}

// Returns one `{ from, to, example }` per module pair; the example is the first `file:line`
// in path order, which keeps failure messages stable between runs.
function collectModuleEdges({ files, sourceFileFor }) {
    const edgesByKey = new Map();
    for (const { absolutePath, repoPath } of files) {
        if (!isModuleEdgeOrigin(repoPath)) {
            continue;
        }
        const sourceFile = sourceFileFor(absolutePath);
        if (!sourceFile) {
            continue;
        }
        const from = moduleLocation(repoPath).module;
        for (const { text, line } of collectModuleSpecifiers(sourceFile)) {
            const targetPath = moduleSpecifierRepoPath(text, repoPath);
            const target = targetPath ? moduleLocation(targetPath) : null;
            if (!target || target.module === from || presentationModuleSegment.test(target.innerPath)) {
                continue;
            }
            const key = `${from}\u0000${target.module}`;
            if (!edgesByKey.has(key)) {
                edgesByKey.set(key, { from, to: target.module, example: `${repoPath}:${line}` });
            }
        }
    }
    return [...edgesByKey.values()];
}

function findModuleManifestFindings({ moduleNames, manifest }) {
    const tierNames = new Set(manifest.tiers.map((tier) => tier.name));
    const findings = [];
    for (const tier of manifest.tiers) {
        for (const allowed of tier.mayDependOn) {
            if (!tierNames.has(allowed)) {
                findings.push(`tier "${tier.name}" may depend on unknown tier "${allowed}"`);
            }
        }
    }
    for (const [name, entry] of Object.entries(manifest.modules)) {
        if (!moduleNames.includes(name)) {
            findings.push(`module ${name} has a tier but no src/modules/${name} directory`);
        } else if (!tierNames.has(entry.tier)) {
            findings.push(`module ${name} names unknown tier "${entry.tier}"`);
        }
    }
    for (const name of moduleNames) {
        if (!Object.hasOwn(manifest.modules, name)) {
            findings.push(`module ${name} has no tier`);
        }
    }
    findings.push(...findAllowedCycleFindings(manifest), ...findAcceptedTierEdgeFindings(manifest));
    return findings.map((reason) => ({ file: moduleTierManifestPath, line: 1, reason }));
}

// Allowances: the manifest's `allowedCycles` and `acceptedTierEdges` are the only rows the gate
// accepts. An absent list allows nothing. Each entry must say why it stands, so an empty or
// missing reason is a manifest finding, never a silently accepted row.
function isNonEmptyText(value) {
    return typeof value === 'string' && value.trim() !== '';
}

function allowedCyclesOf(manifest) {
    return manifest.allowedCycles ?? [];
}

function acceptedTierEdgesOf(manifest) {
    return manifest.acceptedTierEdges ?? [];
}

function findAllowedCycleFindings(manifest) {
    const findings = [];
    const names = new Set();
    for (const [index, cycle] of allowedCyclesOf(manifest).entries()) {
        const label = isNonEmptyText(cycle.name) ? `allowed cycle "${cycle.name}"` : `allowed cycle #${index + 1}`;
        if (!isNonEmptyText(cycle.name)) {
            findings.push(`${label} has no name`);
        } else if (names.has(cycle.name)) {
            findings.push(`${label} is declared twice`);
        }
        names.add(cycle.name);
        const members = Array.isArray(cycle.members) ? cycle.members : [];
        if (new Set(members).size < 2 || new Set(members).size !== members.length) {
            findings.push(`${label} must list at least two distinct members`);
        }
        for (const member of members.filter((candidate) => !Object.hasOwn(manifest.modules, candidate))) {
            findings.push(`${label} names module ${member}, which has no tier`);
        }
        if (!isNonEmptyText(cycle.reason)) {
            findings.push(`${label} has no reason`);
        }
        if (!isNonEmptyText(cycle.retiredBy)) {
            findings.push(`${label} names no decision that would retire it`);
        }
    }
    return findings;
}

function findAcceptedTierEdgeFindings(manifest) {
    const findings = [];
    const seen = new Set();
    for (const edge of acceptedTierEdgesOf(manifest)) {
        const label = `accepted tier edge ${edge.from} → ${edge.to}`;
        const key = `${edge.from}\u0000${edge.to}`;
        if (seen.has(key)) {
            findings.push(`${label} is declared twice`);
        }
        seen.add(key);
        for (const end of [edge.from, edge.to].filter((name) => !Object.hasOwn(manifest.modules, name))) {
            findings.push(`${label} names module ${end}, which has no tier`);
        }
        if (!isNonEmptyText(edge.reason)) {
            findings.push(`${label} has no reason`);
        }
    }
    return findings;
}

function isTierEdgeAllowed(manifest, from, to) {
    const fromTier = manifest.modules[from]?.tier;
    const toTier = manifest.modules[to]?.tier;
    if (fromTier === toTier) {
        return true;
    }
    const tier = manifest.tiers.find((candidate) => candidate.name === fromTier);
    return tier?.mayDependOn.includes(toTier) ?? false;
}

// Tarjan's algorithm. Recursion depth is bounded by the module count.
function findStronglyConnectedComponents(nodes, successorsOf) {
    const indexOf = new Map();
    const lowLinkOf = new Map();
    const stack = [];
    const onStack = new Set();
    const components = [];

    const connect = (node) => {
        indexOf.set(node, indexOf.size);
        lowLinkOf.set(node, indexOf.get(node));
        stack.push(node);
        onStack.add(node);
        for (const successor of successorsOf(node)) {
            if (!indexOf.has(successor)) {
                connect(successor);
                lowLinkOf.set(node, Math.min(lowLinkOf.get(node), lowLinkOf.get(successor)));
            } else if (onStack.has(successor)) {
                lowLinkOf.set(node, Math.min(lowLinkOf.get(node), indexOf.get(successor)));
            }
        }
        if (lowLinkOf.get(node) !== indexOf.get(node)) {
            return;
        }
        const component = [];
        let member;
        do {
            member = stack.pop();
            onStack.delete(member);
            component.push(member);
        } while (member !== node);
        components.push(component);
    };

    for (const node of nodes) {
        if (!indexOf.has(node)) {
            connect(node);
        }
    }
    return components;
}

// Rows carry no file or line, so moving an import never stales an allowance; the example
// edge travels separately in `details`, keyed like the rows, for the failure message only.
export function computeModuleTierRows({ edges, manifest }) {
    const details = new Map();
    const tierRows = edges
        .filter(({ from, to }) => !isTierEdgeAllowed(manifest, from, to))
        .map(({ from, to, example }) => {
            const row = { type: 'module-tier', from, to };
            const fromTier = manifest.modules[from]?.tier;
            const toTier = manifest.modules[to]?.tier;
            details.set(keyOf(row), `${fromTier} may not depend on ${toTier}; e.g. ${example}`);
            return row;
        });

    const successors = new Map();
    for (const { from, to } of edges) {
        successors.set(from, [...(successors.get(from) ?? []), to]);
        successors.set(to, successors.get(to) ?? []);
    }
    const nodes = [...successors.keys()].sort(comparePaths);
    const cycleRows = findStronglyConnectedComponents(nodes, (node) => successors.get(node))
        .filter((component) => component.length > 1)
        .map((component) => ({ type: 'module-cycle', members: [...component].sort(comparePaths) }));

    return { rows: sortRows([...tierRows, ...cycleRows]), details };
}

function allowanceRows(manifest) {
    const cycleRows = allowedCyclesOf(manifest).map(({ members }) => ({
        type: 'module-cycle',
        members: [...members].sort(comparePaths),
    }));
    const tierRows = acceptedTierEdgesOf(manifest).map(({ from, to }) => ({ type: 'module-tier', from, to }));
    return sortRows([...tierRows, ...cycleRows]);
}

// The manifest's allowances are the gate's only known rows, compared exactly: a cycle that gains or
// loses a member is a different row, so it reports as novel beside its allowance reported as stale.
export function judgeModuleTierRows({ rows, manifest }) {
    return compareRows({ current: rows, known: allowanceRows(manifest) });
}

function collectModuleTierState({ repositoryRoot, files, sourceFileFor, manifest }) {
    const moduleNames = readdirSync(resolve(repositoryRoot, 'src/modules'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort(comparePaths);
    const findings = findModuleManifestFindings({ moduleNames, manifest });
    const edges = collectModuleEdges({ files, sourceFileFor });
    return { findings, ...computeModuleTierRows({ edges, manifest }) };
}

function loadModuleTierManifest(repositoryRoot) {
    return require(resolve(repositoryRoot, moduleTierManifestPath));
}

// Worker spawns: dependency-cruiser sees `import` edges, and `new Worker(new URL('./x.ts', import.meta.url))`
// is a URL reference, so the `workers-*` isolation rules reach a Worker entry only by where its file lives.
// An entry outside a `workers/` folder escapes them, so this gate reads every spawn site, resolves its
// target and requires the target under `src/modules/<Module>/workers/` or `src/infra/<area>/workers/`.
//
// A spawn is `new Worker(...)` or `new SharedWorker(...)`; an import specifier whose query carries a
// `worker` or `sharedworker` parameter in any position (`?worker&inline`, `?foo&sharedworker`), which is
// Vite's constructor wrapper, static or dynamic; or an `import.meta.glob` call whose `query` option carries
// one, since Vite emits one constructor per matched file. The patterns are Vite's own
// (`workerOrSharedWorkerRE` and `urlRE` in its worker plugin). A `url` parameter beside it (`?worker&url`)
// makes Vite export a URL string, not spawn: that loads an AudioWorklet processor, which `worklets/`
// isolation covers. A spawn whose target cannot be read from a string literal is reported too, because
// nothing can check where it points; that includes a template-literal dynamic import whose literal text
// carries a worker query and a non-literal `import.meta.glob` pattern.
const workerEntryFolderPath = /^src\/(?:modules\/[^/]+|infra\/[^/]+)\/workers\/.+/;
const workerConstructorNames = new Set(['Worker', 'SharedWorker']);
const workerImportQuery = /(?:\?|&)(?:shared)?worker(?:&|$)/;
const urlImportQuery = /(?:\?|&)url(?:&|$)/;
const nonProductionSegment = /(?:^|\/)(?:__tests__|testing)\//;
const unreadableWorkerTarget = '<target not a string literal>';
const forbiddenInfraWorkerPath = /^src\/(?:app|modules|helpers)(?:\/|$)|^src\/utils\/desktopBridge(?:\.|$)/;
const forbiddenInfraWorkerReason = 'infra worker cannot depend on app, modules, app helpers or desktop IPC';

function isWorkerConstructor(expression) {
    if (ts.isIdentifier(expression)) {
        return workerConstructorNames.has(expression.text);
    }
    return ts.isPropertyAccessExpression(expression) && workerConstructorNames.has(expression.name.text);
}

function isImportMetaUrl(node) {
    return (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === 'url' &&
        ts.isMetaProperty(node.expression) &&
        node.expression.keywordToken === ts.SyntaxKind.ImportKeyword
    );
}

function staticPropertyName(name) {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
        return name.text;
    }
    return null;
}

function unwrappedExpression(node) {
    let current = node;
    while (
        current &&
        (ts.isParenthesizedExpression(current) ||
            ts.isAsExpression(current) ||
            ts.isSatisfiesExpression(current) ||
            ts.isTypeAssertionExpression(current) ||
            ts.isNonNullExpression(current))
    ) {
        current = current.expression;
    }
    return current;
}

function staticGlobQueryValue(node) {
    const value = unwrappedExpression(node);
    if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) {
        return value.text;
    }
    if (ts.isNumericLiteral(value)) {
        return value.text;
    }
    if (value.kind === ts.SyntaxKind.TrueKeyword) {
        return 'true';
    }
    if (value.kind === ts.SyntaxKind.FalseKeyword) {
        return 'false';
    }
    return null;
}

function isImportMetaGlobCall(node) {
    return (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'glob' &&
        ts.isMetaProperty(node.expression.expression) &&
        node.expression.expression.keywordToken === ts.SyntaxKind.ImportKeyword
    );
}

// Mirrors Vite's glob query option: a string gets its leading `?`, an object is stringified with
// `key=value` entries and an empty string value leaves the bare parameter (`?worker`).
function globQueryText(node) {
    const options = unwrappedExpression(node.arguments[1]);
    if (!options || !ts.isObjectLiteralExpression(options)) {
        return null;
    }
    for (const property of options.properties) {
        if (!ts.isPropertyAssignment(property) || staticPropertyName(property.name) !== 'query') {
            continue;
        }
        const value = unwrappedExpression(property.initializer);
        if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) {
            return value.text.startsWith('?') ? value.text : `?${value.text}`;
        }
        if (!ts.isObjectLiteralExpression(value)) {
            return null;
        }
        const entries = [];
        for (const entry of value.properties) {
            if (!ts.isPropertyAssignment(entry)) {
                return null;
            }
            const key = staticPropertyName(entry.name);
            const entryValue = staticGlobQueryValue(entry.initializer);
            if (key === null || entryValue === null) {
                return null;
            }
            entries.push(entryValue === '' ? key : `${key}=${entryValue}`);
        }
        return `?${entries.join('&')}`;
    }
    return null;
}

function workerGlobPatterns(node) {
    const argument = unwrappedExpression(node.arguments[0]);
    if (!argument) {
        return [];
    }
    const elements = ts.isArrayLiteralExpression(argument) ? argument.elements : [argument];
    const patterns = [];
    for (const element of elements) {
        const text = moduleSpecifierText(unwrappedExpression(element));
        if (text === null) {
            patterns.push(null);
        } else if (!text.startsWith('!')) {
            patterns.push(text);
        }
    }
    return patterns;
}

function globPatternRepoPath(pattern, fromRepoPath) {
    if (pattern.startsWith('/')) {
        return posix.normalize(pattern.slice(1));
    }
    if (pattern.startsWith('**')) {
        return posix.normalize(pattern);
    }
    return moduleSpecifierRepoPath(pattern, fromRepoPath);
}

// The placeholder keeps a substitution from joining two literal fragments into a false query match.
function templateExpressionText(node) {
    return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join('\u0000');
}

function workerUrlLiteral(argument) {
    if (
        !argument ||
        !ts.isNewExpression(argument) ||
        !ts.isIdentifier(argument.expression) ||
        argument.expression.text !== 'URL'
    ) {
        return null;
    }
    const [path, base] = argument.arguments ?? [];
    return base && isImportMetaUrl(base) ? moduleSpecifierText(path) : null;
}

// Returns one `{ target, line, glob }` per spawn; `target` is the specifier as written (or a glob
// pattern when `glob` is set), or null when unreadable.
function collectWorkerSpawns(sourceFile) {
    const spawns = [];
    const lineOf = (node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    const visit = (node) => {
        if (ts.isNewExpression(node) && isWorkerConstructor(node.expression)) {
            spawns.push({ target: workerUrlLiteral(node.arguments?.[0]), line: lineOf(node) });
        }
        if (isImportMetaGlobCall(node)) {
            const query = globQueryText(node);
            if (query !== null && workerImportQuery.test(query) && !urlImportQuery.test(query)) {
                for (const pattern of workerGlobPatterns(node)) {
                    spawns.push({ target: pattern, line: lineOf(node), glob: true });
                }
            }
        }
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            const argument = unwrappedExpression(node.arguments[0]);
            if (argument && ts.isTemplateExpression(argument)) {
                const text = templateExpressionText(argument);
                if (workerImportQuery.test(text) && !urlImportQuery.test(text)) {
                    spawns.push({ target: null, line: lineOf(node) });
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    for (const { text, line } of collectModuleSpecifiers(sourceFile)) {
        if (workerImportQuery.test(text) && !urlImportQuery.test(text)) {
            spawns.push({ target: text.slice(0, text.indexOf('?')), line });
        }
    }
    return spawns;
}

function isWorkerSpawnOrigin(repoPath) {
    return sourceFilePath.test(repoPath) && !specFilePath.test(repoPath) && !nonProductionSegment.test(repoPath);
}

// Rows carry no line, like the module tier rows, so moving a spawn within its file never stales the baseline.
export function computeWorkerSpawnRows({ files, sourceFileFor, repositoryRoot = root }) {
    const filesByPath = new Map(files.map((file) => [normalizeFileName(file.absolutePath), file]));
    const environment = createRepositoryTypeEnvironment(repositoryRoot);
    const infraRoots = new Set();
    const details = new Map();
    const rowsByKey = new Map();
    for (const { absolutePath, repoPath } of files) {
        const sourceFile = isWorkerSpawnOrigin(repoPath) ? sourceFileFor(absolutePath) : undefined;
        if (!sourceFile) {
            continue;
        }
        for (const { target, line, glob = false } of collectWorkerSpawns(sourceFile)) {
            let targetPath = null;
            if (target !== null) {
                targetPath = glob ? globPatternRepoPath(target, repoPath) : moduleSpecifierRepoPath(target, repoPath);
            }
            if (targetPath !== null && workerEntryFolderPath.test(targetPath)) {
                if (!glob && targetPath.startsWith('src/infra/')) {
                    const entry = resolveRepositoryModuleSpecifier(
                        target,
                        absolutePath,
                        environment.options,
                        environment.compilerHost
                    );
                    if (entry && filesByPath.has(entry)) {
                        infraRoots.add(entry);
                        continue;
                    }
                    const row = { type: 'worker-spawn', from: repoPath, to: targetPath };
                    rowsByKey.set(keyOf(row), row);
                    details.set(keyOf(row), `infra worker entry cannot be resolved; e.g. line ${line}`);
                    continue;
                }
                continue;
            }
            const row = { type: 'worker-spawn', from: repoPath, to: targetPath ?? unreadableWorkerTarget };
            const key = keyOf(row);
            if (rowsByKey.has(key)) {
                continue;
            }
            rowsByKey.set(key, row);
            details.set(
                key,
                targetPath === null
                    ? `worker target must be new URL('<literal>', import.meta.url), '<literal>?worker' or a literal import.meta.glob pattern; e.g. line ${line}`
                    : `worker entry must live in a workers/ folder; e.g. line ${line}`
            );
        }
    }
    const visited = new Set();
    const visit = (absolutePath, chain) => {
        if (visited.has(absolutePath)) {
            return;
        }
        visited.add(absolutePath);
        const file = filesByPath.get(absolutePath);
        const sourceFile = sourceFileFor(absolutePath);
        if (!file) {
            return;
        }
        if (!sourceFile) {
            const row = { type: 'infra-worker-dependency', from: file.repoPath, to: '<source unavailable>' };
            rowsByKey.set(keyOf(row), row);
            details.set(keyOf(row), `infra worker source AST is unavailable; ${[...chain, file.repoPath].join(' → ')}`);
            return;
        }
        const report = (target, line, reason) => {
            const row = { type: 'infra-worker-dependency', from: file.repoPath, to: target };
            const key = keyOf(row);
            rowsByKey.set(key, row);
            details.set(key, `${reason}; ${[...chain, `${file.repoPath}:${line}`, target].join(' → ')}`);
        };
        const checkDynamic = (node) => {
            if (
                ts.isCallExpression(node) &&
                node.expression.kind === ts.SyntaxKind.ImportKeyword &&
                moduleSpecifierText(node.arguments[0]) === null
            ) {
                report(
                    '<nonliteral import>',
                    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
                    'infra worker dependency must be a literal'
                );
            }
            ts.forEachChild(node, checkDynamic);
        };
        checkDynamic(sourceFile);
        for (const { text, line } of collectModuleSpecifiers(sourceFile)) {
            const localPath = moduleSpecifierRepoPath(text, file.repoPath);
            if (
                (localPath && forbiddenInfraWorkerPath.test(localPath)) ||
                text === '@tauri-apps' ||
                text.startsWith('@tauri-apps/')
            ) {
                report(localPath ?? text, line, forbiddenInfraWorkerReason);
                continue;
            }
            const resolved = resolveRepositoryModuleSpecifier(
                text,
                absolutePath,
                environment.options,
                environment.compilerHost
            );
            if (!resolved) {
                report(localPath ?? text, line, 'infra worker dependency cannot be resolved');
                continue;
            }
            const target = filesByPath.get(resolved);
            if (!target) {
                const resolvedPath = repositoryRelativePath(repositoryRoot, resolved);
                if (localPath || (resolvedPath && !/(?:^|\/)node_modules\//.test(resolvedPath))) {
                    report(localPath ?? resolvedPath, line, 'infra worker dependency is outside the source inventory');
                }
                continue;
            }
            if (forbiddenInfraWorkerPath.test(target.repoPath)) {
                report(target.repoPath, line, forbiddenInfraWorkerReason);
                continue;
            }
            visit(resolved, [...chain, `${file.repoPath}:${line}`]);
        }
    };
    for (const entry of infraRoots) {
        visit(entry, []);
    }
    return { rows: sortRows(rowsByKey.values()), details };
}

export function findWorkerSpawnState(repositoryRoot = root) {
    const files = walkFiles(resolve(repositoryRoot, 'src'))
        .filter((absolutePath) => sourceFilePath.test(absolutePath))
        .map((absolutePath) => ({
            absolutePath,
            repoPath: toPosixPath(relative(repositoryRoot, absolutePath)),
        }));
    const sourceFileFor = (absolutePath) =>
        ts.createSourceFile(
            absolutePath,
            readFileSync(absolutePath, 'utf8'),
            ts.ScriptTarget.Latest,
            true,
            scriptKindFor(absolutePath)
        );
    return computeWorkerSpawnRows({ files, sourceFileFor, repositoryRoot });
}

function scriptKindFor(fileName) {
    if (/\.tsx$/i.test(fileName)) {
        return ts.ScriptKind.TSX;
    }
    if (/\.jsx$/i.test(fileName)) {
        return ts.ScriptKind.JSX;
    }
    if (/\.[mc]?js$/i.test(fileName)) {
        return ts.ScriptKind.JS;
    }
    return ts.ScriptKind.TS;
}

export function findModuleTierState(repositoryRoot = root, manifest = loadModuleTierManifest(repositoryRoot)) {
    const files = walkFiles(resolve(repositoryRoot, 'src/modules')).map((absolutePath) => ({
        absolutePath,
        repoPath: toPosixPath(relative(repositoryRoot, absolutePath)),
    }));
    const sourceFileFor = (absolutePath) =>
        ts.createSourceFile(
            absolutePath,
            readFileSync(absolutePath, 'utf8'),
            ts.ScriptTarget.Latest,
            true,
            scriptKindFor(absolutePath)
        );
    return collectModuleTierState({ repositoryRoot, files, sourceFileFor, manifest });
}

const ambientTransformerMembers = [
    ['Math', 'random'],
    ['crypto', 'randomUUID'],
    ['crypto', 'getRandomValues'],
    ['Date', 'now'],
    ['performance', 'now'],
];

function directMember(node) {
    if (ts.isPropertyAccessExpression(node)) {
        return { object: node.expression, name: node.name.text };
    }
    if (
        ts.isElementAccessExpression(node) &&
        node.argumentExpression &&
        ts.isStringLiteralLike(node.argumentExpression)
    ) {
        return { object: node.expression, name: node.argumentExpression.text };
    }
    return null;
}

function unparenthesized(node) {
    while (ts.isParenthesizedExpression(node)) {
        node = node.expression;
    }
    return node;
}

function isAmbientGlobal(context, sourceFile, node, name) {
    node = unparenthesized(node);
    if (ts.isIdentifier(node)) {
        return node.text === name && isAmbientIdentifier(context, sourceFile, node);
    }
    const member = directMember(node);
    if (!member || member.name !== name) {
        return false;
    }
    const root = unparenthesized(member.object);
    return ts.isIdentifier(root) && globalObjectNames.has(root.text) && isAmbientIdentifier(context, sourceFile, root);
}

function findAmbientTransformerInputs(sourceFile, file, checker) {
    const findings = [];
    const context = { checker };
    function visit(node) {
        const member = directMember(node);
        const ambientMember =
            member &&
            ambientTransformerMembers.some(
                ([owner, name]) => member.name === name && isAmbientGlobal(context, sourceFile, member.object, owner)
            );
        const ambientDate =
            (ts.isCallExpression(node) || (ts.isNewExpression(node) && (node.arguments?.length ?? 0) === 0)) &&
            isAmbientGlobal(context, sourceFile, node.expression, 'Date');
        if (ambientMember || ambientDate) {
            findings.push({
                file,
                line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
                reason: 'ambient input in transformer; pass a recorded value or seed',
            });
        }
        ts.forEachChild(node, visit);
    }
    visit(sourceFile);
    return findings;
}

// One walk and one type program feed the hard static refusal findings, the contract-folder
// re-export register and the module tier scan, so `main()` never builds the program twice.
function buildStaticGuardState(repositoryRoot) {
    const symlinkPaths = [];
    const allSourcePaths = walkFiles(resolve(repositoryRoot, 'src'), symlinkPaths);
    const files = allSourcePaths
        .filter((absolutePath) => /^src\/modules(?:\/|$)/.test(toPosixPath(relative(repositoryRoot, absolutePath))))
        .map((absolutePath) => ({
            absolutePath,
            repoPath: toPosixPath(relative(repositoryRoot, absolutePath)),
        }));
    const symlinkFindings = symlinkPaths.flatMap((absolutePath) => {
        const file = toPosixPath(relative(repositoryRoot, absolutePath));
        if (!hidesSourceFromTheWalk(absolutePath, file)) {
            return [];
        }
        return [{ file, line: 1, reason: 'symbolic link hides source under src from the dependency guard' }];
    });
    const rootIndexes = files
        .map(({ repoPath }) => repoPath)
        .filter(isModuleRootIndex)
        .map((file) => ({ file, line: 1, reason: 'module-root index entry is retired' }));
    const sourcePaths = allSourcePaths.filter((absolutePath) =>
        sourceFilePath.test(toPosixPath(relative(repositoryRoot, absolutePath)))
    );
    const environment = createRepositoryTypeEnvironment(repositoryRoot);
    const { program } = createRepositoryTypeProgram(sourcePaths, environment);
    const checker = program.getTypeChecker();
    const sourceFilesByPath = new Map(
        program.getSourceFiles().map((sourceFile) => [normalizeFileName(sourceFile.fileName), sourceFile])
    );
    const mixedExports = files
        .filter(({ repoPath }) => isUseCaseBarrel(repoPath))
        .flatMap(({ absolutePath, repoPath }) => {
            const sourceFile = sourceFilesByPath.get(normalizeFileName(absolutePath));
            return sourceFile
                ? findMixedTypeValueExportsInSourceFile(sourceFile, repoPath).map((finding) => ({
                      ...finding,
                      reason: 'split mixed value/type exports so type-edge rules can inspect the type export',
                  }))
                : [];
        });
    const commonJsFindings = sourcePaths.flatMap((absolutePath) => {
        const sourceFile = sourceFilesByPath.get(normalizeFileName(absolutePath));
        return sourceFile ? findCommonJsSurfaceFindings({ checker, repositoryRoot, sourceFile }) : [];
    });
    const transformerInputFindings = files
        .filter(
            ({ repoPath }) =>
                /^src\/modules\/[^/]+\/transformers\//.test(repoPath) &&
                sourceFilePath.test(repoPath) &&
                !specFilePath.test(repoPath) &&
                !nonProductionSegment.test(repoPath)
        )
        .flatMap(({ absolutePath, repoPath }) => {
            const sourceFile = sourceFilesByPath.get(normalizeFileName(absolutePath));
            return sourceFile && !sourceFile.isDeclarationFile
                ? findAmbientTransformerInputs(sourceFile, repoPath, checker)
                : [];
        });
    const repositorySourcePaths = sourcePaths.filter((filePath) => isRepositorySourceFile(repositoryRoot, filePath));
    const consumerTargetsByFile = new Map();
    findRepositoryConsumerPaths(
        repositoryRoot,
        sourcePaths,
        sourceFilesByPath,
        checker,
        environment.options,
        environment.compilerHost,
        consumerTargetsByFile
    );
    const repositoryTypeFindings = collectRepositoryTauriTypeFindings(
        repositoryRoot,
        repositorySourcePaths,
        consumerTargetsByFile,
        program,
        environment
    );
    const contractReexportRows = collectContractReexportRows({
        files,
        repositoryRoot,
        sourceFilesByPath,
        options: environment.options,
        compilerHost: environment.compilerHost,
    });
    // Dependency-cruiser only reports nodes reachable from imports. Walk every
    // module file here so an unreferenced model path cannot evade the naming gate.
    const modelCasingFindings = findModelCasingFindings(files.map(({ repoPath }) => repoPath));
    // Dependency-cruiser sees resolved edges, so inspect repository declarations to close type laundering through local aliases.
    const findings = [
        ...commonJsFindings,
        ...transformerInputFindings,
        ...rootIndexes,
        ...mixedExports,
        ...modelCasingFindings,
        ...repositoryTypeFindings,
        ...symlinkFindings,
    ].sort(
        (left, right) =>
            comparePaths(left.file, right.file) ||
            (left.line ?? 0) - (right.line ?? 0) ||
            comparePaths(left.reason, right.reason)
    );
    const sourceFileFor = (absolutePath) => sourceFilesByPath.get(normalizeFileName(absolutePath));
    const sourceFiles = sourcePaths.map((absolutePath) => ({
        absolutePath,
        repoPath: toPosixPath(relative(repositoryRoot, absolutePath)),
    }));
    return { findings, contractReexportRows, files, sourceFiles, sourceFileFor };
}

export function findStaticGuardFindings(repositoryRoot = root) {
    return buildStaticGuardState(repositoryRoot).findings;
}

function depcruiseBin() {
    const localBinary = resolve(root, 'node_modules/.bin/depcruise');
    return existsSync(localBinary) ? localBinary : 'depcruise';
}

const maxCruiseErrorDetailChars = 4096;

function formatCruiseErrorDetail(stderr, stdout) {
    const detail = stderr.trim() || stdout.trim();
    if (detail.length <= maxCruiseErrorDetailChars) {
        return detail;
    }
    return `${detail.slice(0, maxCruiseErrorDetailChars)}... [truncated ${detail.length - maxCruiseErrorDetailChars} chars]`;
}

export function runCruise(gate, { spawn = spawnSync } = {}) {
    const args = [...(gate.roots ?? ['src'])];
    if (gate.config) {
        args.push('--config', resolve(root, gate.config));
    }
    args.push('--output-type', 'json', '--no-cache');

    const result = spawn(depcruiseBin(), args, {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, FORCE_COLOR: '0' },
        maxBuffer: 128 * 1024 * 1024,
        shell: false,
    });
    if (result.error) {
        throw result.error;
    }

    const stdout = result.stdout ?? '';
    const stderr = result.stderr ?? '';
    if (result.signal || result.status !== 0) {
        const outcome = result.signal
            ? `signal ${result.signal} (status ${String(result.status)})`
            : `status ${String(result.status)}`;
        const detail = formatCruiseErrorDetail(stderr, stdout);
        const message = detail
            ? `dependency-cruiser failed with ${outcome}: ${detail}`
            : `dependency-cruiser failed with ${outcome}`;
        throw new Error(message);
    }

    const jsonStart = stdout.indexOf('{');
    if (jsonStart < 0) {
        const detail = formatCruiseErrorDetail(stderr, stdout);
        const message = detail
            ? `dependency-cruiser produced no JSON (status ${String(result.status)}): ${detail}`
            : `dependency-cruiser produced no JSON (status ${String(result.status)})`;
        throw new Error(message);
    }
    return JSON.parse(stdout.slice(jsonStart));
}

function currentRows(gate, cruise) {
    if (gate.static) {
        return sortRows(cruise);
    }
    if (gate.causal) {
        return collectCausalEdges(cruise);
    }
    return sortRows((cruise.summary?.violations ?? []).filter((entry) => entry.rule?.severity === 'error'));
}

function readBaseline(gate, repositoryRoot = root) {
    if (gate.baseline === null) {
        return [];
    }
    const rows = JSON.parse(readFileSync(resolve(repositoryRoot, gate.baseline), 'utf8'));
    if (!Array.isArray(rows)) {
        throw new Error(`Invalid baseline: ${gate.baseline}`);
    }
    return rows;
}

function describeRow(row, rowDetails) {
    if (row.type === 'module-cycle') {
        return `module cycle {${row.members.join(', ')}}`;
    }
    const description = `${row.from} → ${row.to} (${row.rule?.name ?? row.rule ?? row.type})`;
    const detail = rowDetails.get(keyOf(row));
    return detail ? `${description}: ${detail}` : description;
}

function printRows(label, rows, rowDetails) {
    for (const row of rows) {
        console.error(`  ${label}: ${describeRow(row, rowDetails)}`);
    }
}

export function gateVerdict(name, cruise, repositoryRoot = root) {
    const gate = gates[name];
    if (!gate) {
        throw new Error(`Unknown gate: ${name}`);
    }
    const current = currentRows(gate, cruise);
    const known = readBaseline(gate, repositoryRoot);
    return { current, ...compareRows({ current, known }) };
}

function validateGate(name, cruise, rowDetails) {
    const { current, novel, stale } = gateVerdict(name, cruise);
    if (novel.length > 0 || stale.length > 0) {
        printRows('NEW', novel, rowDetails);
        printRows('STALE', stale, rowDetails);
        return false;
    }

    const warningCount = (cruise.summary?.violations ?? []).filter((entry) => entry.rule?.severity === 'warn').length;
    const warningSuffix = warningCount > 0 ? `; ${warningCount} warning(s) remain visible` : '';
    const success = name === 'contractReexports' ? `${current.length} exact ledger row(s)` : 'zero errors';
    console.log(`✔ ${name}: ${success}${warningSuffix}`);
    return true;
}

// The gate passes only when no row is novel and no allowance is stale; `main` exits on this verdict.
export function moduleTiersVerdict({ rows, manifest }) {
    const { novel, stale } = judgeModuleTierRows({ rows, manifest });
    return { ok: novel.length === 0 && stale.length === 0, novel, stale };
}

// Only the contract re-export ledger permits an explicit baseline write.
export function refusesBaselineWrite(name) {
    return name !== 'contractReexports';
}

function validateModuleTiers(moduleTierState, manifest, rowDetails) {
    const { ok, novel, stale } = moduleTiersVerdict({ rows: moduleTierState.rows, manifest });
    if (!ok) {
        printRows('NEW', novel, rowDetails);
        printRows('STALE', stale, rowDetails);
        return false;
    }
    console.log(`✔ moduleTiers: ${moduleTierState.rows.length} row(s), each an exact manifest allowance`);
    return true;
}

function writeBaseline(name, gate, cruise) {
    const rows = currentRows(gate, cruise);
    writeFileSync(resolve(root, gate.baseline), `${JSON.stringify(rows, null, 2)}\n`);
    console.log(`Wrote ${rows.length} ${name} baseline row(s) to ${gate.baseline}`);
}

// Scan only the checked-in ui-scripts source under `.agents`, never other lanes or worktrees.
const warningReferenceRoots = [
    'src',
    'tests',
    'electron',
    'scripts',
    'server',
    'crates',
    'public',
    '.agents/ui-scripts',
];
const warningReferenceNodeModules = /(?:^|\/)node_modules(?:\/|$)/;

function warningReferenceSourceFiles(repositoryRoot) {
    const files = [];
    for (const directory of warningReferenceRoots) {
        const absoluteDirectory = resolve(repositoryRoot, directory);
        if (!existsSync(absoluteDirectory)) {
            continue;
        }
        for (const absolutePath of walkFiles(absoluteDirectory)) {
            const repoPath = toPosixPath(relative(repositoryRoot, absolutePath));
            if (warningReferenceNodeModules.test(repoPath)) {
                continue;
            }
            if (sourceFilePath.test(repoPath)) {
                files.push(repoPath);
            }
        }
    }
    for (const entry of readdirSync(repositoryRoot, { withFileTypes: true })) {
        if (!entry.isFile() || !sourceFilePath.test(entry.name)) {
            continue;
        }
        files.push(entry.name);
    }
    return [...new Set(files)].sort(comparePaths);
}

function warningReferenceFallback(repositoryRoot, specifier, fromRepoPath) {
    let baseRepoPath;
    if (specifier.startsWith('.')) {
        baseRepoPath = posix.normalize(posix.join(posix.dirname(fromRepoPath), specifier));
    } else if (specifier.startsWith('#/')) {
        baseRepoPath = posix.normalize(`src/${specifier.slice(2)}`);
    } else if (specifier.startsWith('/')) {
        baseRepoPath = posix.normalize(specifier.slice(1));
    } else {
        return null;
    }
    if (baseRepoPath.startsWith('..') || posix.isAbsolute(baseRepoPath)) {
        return null;
    }
    const base = resolve(repositoryRoot, baseRepoPath);
    const candidates = [
        base,
        ...['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.d.ts'].map(
            (extension) => `${base}${extension}`
        ),
        ...['index.ts', 'index.tsx', 'index.mts', 'index.cts', 'index.js', 'index.jsx', 'index.mjs', 'index.cjs'].map(
            (entry) => resolve(base, entry)
        ),
    ];
    for (const candidate of candidates) {
        if (!existsSync(candidate)) {
            continue;
        }
        const repoPath = toPosixPath(relative(repositoryRoot, candidate));
        if (repoPath.startsWith('..') || warningReferenceNodeModules.test(repoPath)) {
            continue;
        }
        if (sourceFilePath.test(repoPath)) {
            return repoPath;
        }
    }
    return null;
}

function warningReferenceResolver(repositoryRoot) {
    const environment = createRepositoryTypeEnvironment(repositoryRoot);
    return (specifier, fromRepoPath) => {
        const resolvedAbsolute = resolveRepositoryModuleSpecifier(
            specifier,
            resolve(repositoryRoot, fromRepoPath),
            environment.options,
            environment.compilerHost
        );
        if (resolvedAbsolute !== null) {
            const repoPath = toPosixPath(relative(repositoryRoot, resolvedAbsolute));
            if (!repoPath.startsWith('..') && !warningReferenceNodeModules.test(repoPath)) {
                return repoPath;
            }
        }
        return warningReferenceFallback(repositoryRoot, specifier, fromRepoPath);
    };
}

function currentWarningCensusRows(cruise, repositoryRoot) {
    const warnings = (cruise.summary?.violations ?? []).filter((entry) => entry.rule?.severity === 'warn');
    if (warnings.length === 0) {
        return [];
    }
    const sourceFiles = warningReferenceSourceFiles(repositoryRoot);
    const readSource = (repoPath) => readFileSync(resolve(repositoryRoot, repoPath), 'utf8');
    const candidateSources = selectWarningReferenceSources({ warnings, sourceFiles, readSource });
    const references = collectWarningReferences({
        sourceFiles,
        candidateFiles: candidateSources,
        readSource,
        resolveSpecifier: warningReferenceResolver(repositoryRoot),
    });
    return classifyWarningRows({ warnings, references });
}

function readWarningCensus(repositoryRoot) {
    const censusPath = resolve(repositoryRoot, WARNING_CENSUS_PATH);
    if (!existsSync(censusPath)) {
        return null;
    }
    return parseWarningCensus(readFileSync(censusPath, 'utf8'));
}

function describeWarningEvidence(row) {
    if (row.evidence.length === 0) {
        return 'no reference found';
    }
    const shown = row.evidence.slice(0, 3).map((entry) => `${entry.file} (${entry.reference})`);
    const remaining = row.evidence.length - shown.length;
    const suffix = remaining > 0 ? ` (+${remaining} more)` : '';
    return `${shown.join(', ')}${suffix}`;
}

function printWarningCensusRows(rows) {
    for (const row of rows) {
        console.log(`  warning: ${row.from} (${row.rule.name}) — ${row.classification}: ${describeWarningEvidence(row)}`);
    }
}

export function validateWarningCensus(mainCruise, repositoryRoot = root) {
    if (mainCruise === null) {
        throw new Error('The main gate did not produce a warning census cruise');
    }
    const currentRows = currentWarningCensusRows(mainCruise, repositoryRoot);
    const knownRows = readWarningCensus(repositoryRoot);
    console.log(`warning census: ${currentRows.length} warning row(s) classified from direct references`);
    printWarningCensusRows(currentRows);
    if (knownRows === null) {
        console.error(
            `Missing warning census ${WARNING_CENSUS_PATH}. Generate it with: node scripts/check-dependency-boundaries.mjs --write-warning-census`
        );
        console.error(`warning census rows (current):\n${warningCensusText(currentRows)}`);
        return false;
    }
    const verdict = judgeWarningCensus({ current: currentRows, known: knownRows });
    if (verdict.ok) {
        console.log(`✔ warnings: ${currentRows.length} exact census row(s), each classified from direct references`);
        return true;
    }
    for (const row of verdict.novel) {
        console.error(`  NEW warning: ${row.from} (${row.rule.name}) — ${row.classification}`);
    }
    for (const row of verdict.stale) {
        console.error(`  STALE warning: ${row.from} (${row.rule.name}) — ${row.classification}`);
    }
    for (const { current } of verdict.changed) {
        console.error(`  CHANGED warning: ${current.from} (${current.rule.name})`);
    }
    console.error(`warning census rows (current):\n${warningCensusText(currentRows)}`);
    console.error(
        `warning census: ${verdict.novel.length} novel, ${verdict.stale.length} stale, ${verdict.changed.length} changed row(s). Update ${WARNING_CENSUS_PATH} with ` +
            'node scripts/check-dependency-boundaries.mjs --write-warning-census, or restore the warning.'
    );
    return false;
}

function main() {
    const writeIndex = process.argv.indexOf('--write-baseline');
    const writeWarningCensusIndex = process.argv.indexOf('--write-warning-census');
    if (writeIndex >= 0 && writeWarningCensusIndex >= 0) {
        console.error('Pass only one of --write-baseline and --write-warning-census.');
        process.exit(1);
    }
    if (writeIndex >= 0 && refusesBaselineWrite(process.argv[writeIndex + 1])) {
        console.error('Only contractReexports has a writable baseline. Fix violations in the owning gate.');
        process.exit(1);
    }
    const {
        findings: guardFindings,
        contractReexportRows,
        files,
        sourceFiles,
        sourceFileFor,
    } = buildStaticGuardState(root);
    const moduleTierManifest = loadModuleTierManifest(root);
    const moduleTierState = collectModuleTierState({
        repositoryRoot: root,
        files,
        sourceFileFor,
        manifest: moduleTierManifest,
    });
    const staticFindings = [...guardFindings, ...moduleTierState.findings];
    const workerSpawnState = computeWorkerSpawnRows({ files: sourceFiles, sourceFileFor, repositoryRoot: root });
    const staticRows = {
        contractReexports: contractReexportRows,
        workerSpawns: workerSpawnState.rows,
    };
    const rowDetails = new Map([...moduleTierState.details, ...workerSpawnState.details]);
    if (staticFindings.length > 0) {
        for (const finding of staticFindings) {
            console.error(`${finding.file}:${finding.line}: ${finding.reason}`);
        }
        process.exit(1);
    }

    if (writeWarningCensusIndex >= 0) {
        const cruise = runCruise(gates.main);
        const rows = currentWarningCensusRows(cruise, root);
        const text = warningCensusText(rows);
        parseWarningCensus(text);
        writeFileSync(resolve(root, WARNING_CENSUS_PATH), text);
        console.log(`Wrote ${rows.length} warning census row(s) to ${WARNING_CENSUS_PATH}`);
        return;
    }

    if (writeIndex >= 0) {
        const name = process.argv[writeIndex + 1];
        writeBaseline(name, gates.contractReexports, contractReexportRows);
        return;
    }

    let valid = true;
    let mainCruise = null;
    for (const [name, gate] of Object.entries(gates)) {
        const cruise = gate.static ? staticRows[name] : runCruise(gate);
        if (name === 'main') {
            mainCruise = cruise;
        }
        valid = validateGate(name, cruise, rowDetails) && valid;
    }
    const moduleTiersValid = validateModuleTiers(moduleTierState, moduleTierManifest, rowDetails);
    const warningCensusValid = validateWarningCensus(mainCruise, root);
    if (!valid) {
        console.error(
            '\nFix violations in the owning gate. For an intentional contract re-export ledger change, use --write-baseline contractReexports.'
        );
    }
    if (!moduleTiersValid) {
        console.error(
            `\nmoduleTiers: declare, shrink or delete the allowance in ${moduleTierManifestPath}, with its reason.`
        );
    }
    if (!warningCensusValid) {
        console.error(`\nwarning census: reconcile ${WARNING_CENSUS_PATH} or restore the warning.`);
    }
    if (!valid || !moduleTiersValid || !warningCensusValid) {
        process.exit(1);
    }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
    main();
}
