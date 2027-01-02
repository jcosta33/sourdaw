import ts from 'typescript';

export type ResolvedSpecifier =
    | { kind: 'local'; path: string }
    | { kind: 'external' }
    | { kind: 'unresolved' };

export type ModuleGraphView = {
    getImporters(file: string): ReadonlySet<string>;
    resolveSpecifier(importer: string, specifier: string): Promise<ResolvedSpecifier>;
    readSource(file: string): string | undefined;
};

type ParsedBarrelEntry =
    | { kind: 'star'; specifier: string }
    | { kind: 'namespace'; exportedName: string; specifier: string }
    | { kind: 'named'; exportedName: string; importedName: string; specifier: string };

type ResolvedBarrelEntry =
    | { kind: 'star'; targetPath: string }
    | { kind: 'namespace'; exportedName: string; targetPath: string }
    | { kind: 'named'; exportedName: string; importedName: string; targetPath: string };

type ParsedPureBarrel = {
    entries: readonly ResolvedBarrelEntry[];
    explicitExportNames: ReadonlySet<string>;
};

type StaticConsumerEdge =
    | { kind: 'whole'; specifier: string }
    | { kind: 'named'; specifier: string; symbols: readonly string[] };

type ConsumerAstSummary =
    | { failClosed: true }
    | {
          failClosed: false;
          hasOpaqueDynamicImport: boolean;
          staticEdges: readonly StaticConsumerEdge[];
          dynamicSpecifiers: readonly string[];
      };

type ConsumerUsage = { kind: 'whole' } | { kind: 'named'; symbols: ReadonlySet<string> };

type DirtyState = {
    wholeFileDirty: boolean;
    wildcardDirty: boolean;
    dirtySymbols: Set<string>;
};

const JS_TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;
const DECLARATION_EXTENSIONS = ['.d.ts', '.d.mts', '.d.cts'] as const;
const VITEST_MODULE_METHODS = new Set(['mock', 'doMock', 'unmock', 'doUnmock', 'importActual', 'importMock']);
const AST_ERROR_FLAGS = ts.NodeFlags.ThisNodeHasError | ts.NodeFlags.ThisNodeOrAnySubNodesHasError;

function isEligibleJsTsFile(file: string): boolean {
    if (DECLARATION_EXTENSIONS.some((extension) => file.endsWith(extension))) {
        return false;
    }
    return JS_TS_EXTENSIONS.some((extension) => file.endsWith(extension));
}

function scriptKindFor(file: string): ts.ScriptKind {
    if (file.endsWith('.tsx')) {
        return ts.ScriptKind.TSX;
    }
    if (file.endsWith('.jsx')) {
        return ts.ScriptKind.JSX;
    }
    if (file.endsWith('.js') || file.endsWith('.mjs') || file.endsWith('.cjs')) {
        return ts.ScriptKind.JS;
    }
    return ts.ScriptKind.TS;
}

function hasAstSyntaxError(root: ts.Node): boolean {
    let foundError = false;
    const visit = (node: ts.Node): void => {
        if (foundError) {
            return;
        }
        if ((node.flags & AST_ERROR_FLAGS) !== 0) {
            foundError = true;
            return;
        }
        ts.forEachChild(node, visit);
    };
    visit(root);
    return foundError;
}

function parseCleanSourceFile(file: string, source: string | undefined): ts.SourceFile | undefined {
    if (source === undefined || !isEligibleJsTsFile(file)) {
        return undefined;
    }
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, scriptKindFor(file));
    if (hasAstSyntaxError(sourceFile)) {
        return undefined;
    }
    return sourceFile;
}

function isTypeOnlyImportDeclaration(statement: ts.ImportDeclaration): boolean {
    const clause = statement.importClause;
    if (clause === undefined) {
        return false;
    }
    if (clause.isTypeOnly) {
        return true;
    }
    if (clause.name !== undefined || clause.namedBindings === undefined || !ts.isNamedImports(clause.namedBindings)) {
        return false;
    }
    const { elements } = clause.namedBindings;
    return elements.length > 0 && elements.every((element) => element.isTypeOnly);
}

function extractBarrelExportEntries(statement: ts.ExportDeclaration): ParsedBarrelEntry[] | null {
    if (statement.moduleSpecifier === undefined || !ts.isStringLiteral(statement.moduleSpecifier)) {
        return null;
    }
    if (statement.isTypeOnly) {
        return [];
    }
    const specifier = statement.moduleSpecifier.text;
    const { exportClause } = statement;
    if (exportClause === undefined) {
        return [{ kind: 'star', specifier }];
    }
    if (ts.isNamespaceExport(exportClause)) {
        return [{ kind: 'namespace', exportedName: exportClause.name.text, specifier }];
    }
    const entries: ParsedBarrelEntry[] = [];
    for (const element of exportClause.elements) {
        if (!element.isTypeOnly) {
            entries.push({
                kind: 'named',
                exportedName: element.name.text,
                importedName: (element.propertyName ?? element.name).text,
                specifier,
            });
        }
    }
    return entries;
}

function parsePureBarrelStatements(sourceFile: ts.SourceFile): ParsedBarrelEntry[] | null {
    const entries: ParsedBarrelEntry[] = [];
    for (const statement of sourceFile.statements) {
        if (
            ts.isEmptyStatement(statement) ||
            ts.isTypeAliasDeclaration(statement) ||
            ts.isInterfaceDeclaration(statement)
        ) {
            continue;
        }
        if (ts.isImportDeclaration(statement)) {
            if (!isTypeOnlyImportDeclaration(statement)) {
                return null;
            }
            continue;
        }
        if (ts.isExportDeclaration(statement)) {
            const parsed = extractBarrelExportEntries(statement);
            if (parsed === null) {
                return null;
            }
            entries.push(...parsed);
            continue;
        }
        return null;
    }
    return entries;
}

async function resolvePureBarrel(
    file: string,
    graph: ModuleGraphView,
    resolveCached: (importer: string, specifier: string) => Promise<ResolvedSpecifier>
): Promise<ParsedPureBarrel | null> {
    const sourceFile = parseCleanSourceFile(file, graph.readSource(file));
    if (sourceFile === undefined) {
        return null;
    }
    const parsedEntries = parsePureBarrelStatements(sourceFile);
    if (parsedEntries === null) {
        return null;
    }
    const resolvedEntries: ResolvedBarrelEntry[] = [];
    const explicitExportNames = new Set<string>();
    for (const entry of parsedEntries) {
        const resolved = await resolveCached(file, entry.specifier);
        if (resolved.kind === 'unresolved') {
            return null;
        }
        if (entry.kind === 'named' || entry.kind === 'namespace') {
            explicitExportNames.add(entry.exportedName);
        }
        if (resolved.kind !== 'local') {
            continue;
        }
        if (entry.kind === 'star') {
            resolvedEntries.push({ kind: 'star', targetPath: resolved.path });
        } else if (entry.kind === 'namespace') {
            resolvedEntries.push({ kind: 'namespace', exportedName: entry.exportedName, targetPath: resolved.path });
        } else {
            resolvedEntries.push({
                kind: 'named',
                exportedName: entry.exportedName,
                importedName: entry.importedName,
                targetPath: resolved.path,
            });
        }
    }
    return { entries: resolvedEntries, explicitExportNames };
}

function staticEdgeFromImport(statement: ts.ImportDeclaration): StaticConsumerEdge | undefined {
    if (isTypeOnlyImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
        return undefined;
    }
    const specifier = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (clause === undefined) {
        return { kind: 'whole', specifier };
    }
    if (clause.namedBindings !== undefined && ts.isNamespaceImport(clause.namedBindings)) {
        return { kind: 'whole', specifier };
    }
    const symbols: string[] = [];
    if (clause.name !== undefined) {
        symbols.push('default');
    }
    if (clause.namedBindings !== undefined) {
        for (const element of clause.namedBindings.elements) {
            if (!element.isTypeOnly) {
                symbols.push((element.propertyName ?? element.name).text);
            }
        }
    }
    return symbols.length === 0 ? { kind: 'whole', specifier } : { kind: 'named', specifier, symbols };
}

function staticEdgeFromExport(statement: ts.ExportDeclaration): StaticConsumerEdge | undefined {
    if (
        statement.isTypeOnly ||
        statement.moduleSpecifier === undefined ||
        !ts.isStringLiteral(statement.moduleSpecifier)
    ) {
        return undefined;
    }
    const specifier = statement.moduleSpecifier.text;
    const { exportClause } = statement;
    if (exportClause === undefined || ts.isNamespaceExport(exportClause)) {
        return { kind: 'whole', specifier };
    }
    const { elements } = exportClause;
    if (elements.length > 0 && elements.every((element) => element.isTypeOnly)) {
        return undefined;
    }
    const symbols: string[] = [];
    for (const element of elements) {
        if (!element.isTypeOnly) {
            symbols.push((element.propertyName ?? element.name).text);
        }
    }
    return symbols.length === 0 ? { kind: 'whole', specifier } : { kind: 'named', specifier, symbols };
}

function isVitestModuleTargetCall(expression: ts.Expression): boolean {
    if (!ts.isPropertyAccessExpression(expression) || !ts.isIdentifier(expression.expression)) {
        return false;
    }
    const receiver = expression.expression.text;
    return (receiver === 'vi' || receiver === 'vitest') && VITEST_MODULE_METHODS.has(expression.name.text);
}

function isImportMetaGlobCall(expression: ts.Expression): boolean {
    return (
        ts.isPropertyAccessExpression(expression) &&
        expression.name.text === 'glob' &&
        ts.isMetaProperty(expression.expression) &&
        expression.expression.keywordToken === ts.SyntaxKind.ImportKeyword
    );
}

function isDynamicModuleCall(expression: ts.Expression): boolean {
    return (
        expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(expression) && expression.text === 'require') ||
        isVitestModuleTargetCall(expression)
    );
}

function buildConsumerAstSummary(file: string, source: string | undefined): ConsumerAstSummary {
    const sourceFile = parseCleanSourceFile(file, source);
    if (sourceFile === undefined) {
        return { failClosed: true };
    }
    const staticEdges: StaticConsumerEdge[] = [];
    for (const statement of sourceFile.statements) {
        if (ts.isImportDeclaration(statement)) {
            const edge = staticEdgeFromImport(statement);
            if (edge !== undefined) {
                staticEdges.push(edge);
            }
        } else if (ts.isExportDeclaration(statement)) {
            const edge = staticEdgeFromExport(statement);
            if (edge !== undefined) {
                staticEdges.push(edge);
            }
        }
    }
    let hasOpaqueDynamicImport = false;
    const dynamicSpecifiers: string[] = [];
    const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
            if (isImportMetaGlobCall(node.expression)) {
                hasOpaqueDynamicImport = true;
            } else if (isDynamicModuleCall(node.expression)) {
                const firstArg = node.arguments[0];
                if (firstArg !== undefined && ts.isStringLiteralLike(firstArg)) {
                    dynamicSpecifiers.push(firstArg.text);
                } else {
                    hasOpaqueDynamicImport = true;
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    ts.forEachChild(sourceFile, visit);
    return { failClosed: false, hasOpaqueDynamicImport, staticEdges, dynamicSpecifiers };
}

async function analyzeConsumerUsage(
    consumerFile: string,
    targetBarrel: string,
    summary: ConsumerAstSummary,
    resolveCached: (importer: string, specifier: string) => Promise<ResolvedSpecifier>
): Promise<ConsumerUsage> {
    if (summary.failClosed || summary.hasOpaqueDynamicImport) {
        return { kind: 'whole' };
    }
    for (const specifier of summary.dynamicSpecifiers) {
        const resolved = await resolveCached(consumerFile, specifier);
        if (resolved.kind === 'unresolved' || (resolved.kind === 'local' && resolved.path === targetBarrel)) {
            return { kind: 'whole' };
        }
    }
    let matchedTarget = false;
    const referencedSymbols = new Set<string>();
    for (const edge of summary.staticEdges) {
        const resolved = await resolveCached(consumerFile, edge.specifier);
        if (resolved.kind !== 'local' || resolved.path !== targetBarrel) {
            continue;
        }
        matchedTarget = true;
        if (edge.kind === 'whole') {
            return { kind: 'whole' };
        }
        for (const symbolName of edge.symbols) {
            referencedSymbols.add(symbolName);
        }
    }
    return matchedTarget ? { kind: 'named', symbols: referencedSymbols } : { kind: 'whole' };
}

function getOrCreateDirtyState(states: Map<string, DirtyState>, file: string): DirtyState {
    const existing = states.get(file);
    if (existing !== undefined) {
        return existing;
    }
    const created: DirtyState = { wholeFileDirty: false, wildcardDirty: false, dirtySymbols: new Set() };
    states.set(file, created);
    return created;
}

function markWholeFileDirty(state: DirtyState): boolean {
    if (state.wholeFileDirty) {
        return false;
    }
    state.wholeFileDirty = true;
    return true;
}

function markWildcardDirty(state: DirtyState): boolean {
    if (state.wholeFileDirty || state.wildcardDirty) {
        return false;
    }
    state.wildcardDirty = true;
    return true;
}

function markSymbolDirty(state: DirtyState, symbolName: string): boolean {
    if (state.wholeFileDirty || state.dirtySymbols.has(symbolName)) {
        return false;
    }
    state.dirtySymbols.add(symbolName);
    return true;
}

function isBarrelSymbolDirty(barrel: ParsedPureBarrel, state: DirtyState, symbolName: string): boolean {
    if (state.wholeFileDirty || state.dirtySymbols.has(symbolName)) {
        return true;
    }
    if (state.wildcardDirty) {
        return !barrel.explicitExportNames.has(symbolName);
    }
    return false;
}

function propagateToBarrelImporter(
    importerBarrel: ParsedPureBarrel,
    importerState: DirtyState,
    sourceFile: string,
    sourceBarrel: ParsedPureBarrel | null,
    sourceState: DirtyState
): boolean {
    const matchingEntries = importerBarrel.entries.filter((entry) => entry.targetPath === sourceFile);
    if (matchingEntries.length === 0) {
        return markWholeFileDirty(importerState);
    }
    let grew = false;
    for (const entry of matchingEntries) {
        if (entry.kind === 'named') {
            const symbolDirty =
                sourceState.wholeFileDirty ||
                (sourceBarrel !== null && isBarrelSymbolDirty(sourceBarrel, sourceState, entry.importedName));
            if (symbolDirty && markSymbolDirty(importerState, entry.exportedName)) {
                grew = true;
            }
        } else if (entry.kind === 'namespace') {
            const anyDirty =
                sourceState.wholeFileDirty || sourceState.wildcardDirty || sourceState.dirtySymbols.size > 0;
            if (anyDirty && markSymbolDirty(importerState, entry.exportedName)) {
                grew = true;
            }
        } else if (sourceState.wholeFileDirty || sourceState.wildcardDirty) {
            if (markWildcardDirty(importerState)) {
                grew = true;
            }
        } else {
            for (const symbolName of sourceState.dirtySymbols) {
                if (symbolName !== 'default' && markSymbolDirty(importerState, symbolName)) {
                    grew = true;
                }
            }
        }
    }
    return grew;
}

export async function propagateSymbolAwareAffectedFiles(
    changedFiles: readonly string[],
    graph: ModuleGraphView
): Promise<ReadonlySet<string>> {
    const dirtyStates = new Map<string, DirtyState>();
    const queue: string[] = [];
    const inQueue = new Set<string>();
    const resolveCache = new Map<string, Promise<ResolvedSpecifier>>();
    const barrelCache = new Map<string, Promise<ParsedPureBarrel | null>>();
    const consumerCache = new Map<string, ConsumerAstSummary>();

    const enqueue = (file: string): void => {
        if (!inQueue.has(file)) {
            inQueue.add(file);
            queue.push(file);
        }
    };
    const resolveCached = (importer: string, specifier: string): Promise<ResolvedSpecifier> => {
        const key = `${importer}\0${specifier}`;
        const cached = resolveCache.get(key);
        if (cached !== undefined) {
            return cached;
        }
        const pending = graph.resolveSpecifier(importer, specifier);
        resolveCache.set(key, pending);
        return pending;
    };
    const getPureBarrel = (file: string): Promise<ParsedPureBarrel | null> => {
        const cached = barrelCache.get(file);
        if (cached !== undefined) {
            return cached;
        }
        const pending = resolvePureBarrel(file, graph, resolveCached);
        barrelCache.set(file, pending);
        return pending;
    };
    const getConsumerSummary = (file: string): ConsumerAstSummary => {
        const cached = consumerCache.get(file);
        if (cached !== undefined) {
            return cached;
        }
        const summary = buildConsumerAstSummary(file, graph.readSource(file));
        consumerCache.set(file, summary);
        return summary;
    };

    for (const file of changedFiles) {
        const state = getOrCreateDirtyState(dirtyStates, file);
        if (markWholeFileDirty(state)) {
            enqueue(file);
        }
    }

    for (let head = 0; head < queue.length; head += 1) {
        const file = queue[head];
        if (file === undefined) {
            continue;
        }
        inQueue.delete(file);
        const fileState = dirtyStates.get(file);
        if (fileState === undefined) {
            continue;
        }
        const fileBarrel = fileState.wholeFileDirty ? null : await getPureBarrel(file);
        for (const importer of graph.getImporters(file)) {
            const importerState = getOrCreateDirtyState(dirtyStates, importer);
            if (importerState.wholeFileDirty) {
                continue;
            }
            const importerBarrel = await getPureBarrel(importer);
            if (importerBarrel !== null) {
                if (propagateToBarrelImporter(importerBarrel, importerState, file, fileBarrel, fileState)) {
                    enqueue(importer);
                }
                continue;
            }
            if (fileBarrel === null) {
                if (markWholeFileDirty(importerState)) {
                    enqueue(importer);
                }
                continue;
            }
            const usage = await analyzeConsumerUsage(importer, file, getConsumerSummary(importer), resolveCached);
            const isAffected =
                usage.kind === 'whole' ||
                [...usage.symbols].some((symbolName) => isBarrelSymbolDirty(fileBarrel, fileState, symbolName));
            if (isAffected && markWholeFileDirty(importerState)) {
                enqueue(importer);
            }
        }
    }

    const affected = new Set<string>();
    for (const [file, state] of dirtyStates) {
        if (state.wholeFileDirty || state.wildcardDirty || state.dirtySymbols.size > 0) {
            affected.add(file);
        }
    }
    return affected;
}
