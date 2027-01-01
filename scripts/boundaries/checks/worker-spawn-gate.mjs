import { readFileSync } from 'node:fs';
import { posix, relative, resolve } from 'node:path';

import { keyOf, sortRows } from './gate-rows.mjs';
import {
    collectModuleSpecifiers,
    createRepositoryTypeEnvironment,
    moduleSpecifierRepoPath,
    moduleSpecifierText,
    normalizeFileName,
    nonProductionSegment,
    repositoryRelativePath,
    resolveRepositoryModuleSpecifier,
    root,
    scriptKindFor,
    sourceFilePath,
    specFilePath,
    toPosixPath,
    ts,
    walkFiles,
} from './source-environment.mjs';

// Worker spawns: dependency-cruiser sees `import` edges, and `new Worker(new URL('./x.ts', import.meta.url))`
// is a URL reference, so the `workers-*` isolation rules reach a Worker entry only by where its file lives.
// An entry outside a `workers/` folder escapes them, so this gate reads every spawn site, resolves its
// target and requires the target under a module's `workers/` folder or an infra area's `workers/` folder.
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
