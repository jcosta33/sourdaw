import { createRequire } from 'node:module';
import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs';
import { dirname, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export const ts = require('typescript');
const { SOURCE_FILE_RE, SPEC_FILE_RE } = require('../dependency-cruiser.shared.cjs');

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

export const specFilePath = new RegExp(SPEC_FILE_RE, 'i');
export const nonProductionSegment = /(?:^|\/)(?:__tests__|testing)\//;

export const sourceFilePath = new RegExp(SOURCE_FILE_RE, 'i');
const moduleRootRepositoryPath = /^src\/modules\/[^/]+\/repositories(?:\/|$)/;
export const desktopBridgeModulePath = /(?:^|\/)utils\/desktopBridge(?:\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx))?$/i;
export const commonJsRuntimeNames = new Set(['exports', 'module', 'require']);
export const globalObjectNames = new Set(['global', 'globalThis', 'self', 'window']);

export function toPosixPath(filePath) {
    return filePath.replaceAll('\\', '/');
}

export function comparePaths(left, right) {
    if (left < right) {
        return -1;
    }
    if (left > right) {
        return 1;
    }
    return 0;
}

export function moduleSpecifierText(node) {
    if (!node) {
        return null;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        return node.text;
    }
    return null;
}

export function entityNameRoot(entityName) {
    if (ts.isIdentifier(entityName)) {
        return entityName;
    }
    if (ts.isQualifiedName(entityName) || ts.isPropertyAccessExpression(entityName)) {
        return entityNameRoot(entityName.expression ?? entityName.left);
    }
    return null;
}

export function normalizeFileName(filePath) {
    return toPosixPath(resolve(filePath));
}

export function repositoryRelativePath(repositoryRoot, filePath) {
    const relativePath = toPosixPath(relative(repositoryRoot, filePath));
    return relativePath.startsWith('../') || relativePath === '..' ? null : relativePath;
}

export function isRepositorySourceFile(repositoryRoot, filePath) {
    const relativePath = repositoryRelativePath(repositoryRoot, filePath);
    return Boolean(relativePath && moduleRootRepositoryPath.test(relativePath) && sourceFilePath.test(relativePath));
}

export function hasModifier(node, kind) {
    return (node.modifiers ?? []).some((modifier) => modifier.kind === kind);
}

export function isNamedDeclaration(node) {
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

export function isPrivateMember(member) {
    if (member.name && ts.isPrivateIdentifier(member.name)) {
        return true;
    }
    return (member.modifiers ?? []).some(
        (modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword || modifier.kind === ts.SyntaxKind.ProtectedKeyword
    );
}

// Anchored to a package's own lib directory. A repository file named like a TypeScript library
// declaration is project code, and the type walk skips whole categories of member for a library
// type — misfiling one project file here makes it invisible.
export function isTypeScriptLibraryFile(fileName) {
    const posixPath = toPosixPath(fileName);
    return /\/typescript\/lib\//.test(posixPath) || /\/node_modules\/.*\/lib\.[^/]+\.d\.ts$/.test(posixPath);
}

export function isExternalDeclarationFile(fileName) {
    return /\/node_modules\//.test(toPosixPath(fileName));
}

export function bindingIdentifiers(name) {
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

export function symbolAtLocation(context, identifier) {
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
export function isAmbientIdentifier(context, sourceFile, node) {
    const symbol = referencedSymbol(context, node);
    return !(symbol?.declarations ?? []).some((declaration) => shadowsCommonJsRuntime(sourceFile, declaration));
}

// A declaration's own name introduces the identifier instead of reading it, so `interface Options {
// module: string }` and `const exports = instance.exports` are both clean at the name itself. This
// is what keeps an ambient `.d.ts` from reporting the very names it declares.
export function isDeclarationNamePosition(node) {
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
export function isMemberNamePosition(node) {
    const { parent } = node;
    if (ts.isPropertyAccessExpression(parent)) {
        return parent.name === node && !isGlobalObjectReference(parent.expression);
    }
    if (ts.isQualifiedName(parent)) {
        return parent.right === node;
    }
    return false;
}

export function createRepositoryTypeEnvironment(repositoryRoot) {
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

export function createRepositoryTypeProgram(rootPaths, environment) {
    const program = ts.createProgram({
        host: environment.compilerHost,
        options: environment.options,
        rootNames: [...new Set(rootPaths.map(normalizeFileName))],
    });
    return { checker: program.getTypeChecker(), program };
}

export function resolveRepositoryModuleSpecifier(moduleSpecifier, containingFile, options, moduleResolutionHost) {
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

export function addToSetMap(map, key, value) {
    if (!value) {
        return;
    }
    const values = map.get(key) ?? new Set();
    values.add(value);
    map.set(key, values);
}

export function walkFiles(directory, symlinkPaths = []) {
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
// which leaves documentation links alone across the source tree.
export function hidesSourceFromTheWalk(absolutePath, file) {
    if (sourceFilePath.test(file)) {
        return true;
    }
    try {
        return statSync(absolutePath).isDirectory();
    } catch {
        return false;
    }
}

export function moduleSpecifierRepoPath(moduleSpecifier, fromRepoPath) {
    if (moduleSpecifier.startsWith('#/')) {
        return `src/${moduleSpecifier.slice(2)}`;
    }
    if (moduleSpecifier.startsWith('.')) {
        return posix.normalize(posix.join(posix.dirname(fromRepoPath), moduleSpecifier));
    }
    return null;
}

export function collectModuleSpecifiers(sourceFile) {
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

export function scriptKindFor(fileName) {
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
