import ts from 'typescript';

export type ResolvedSpecifier = { kind: 'local'; path: string } | { kind: 'external' } | { kind: 'unresolved' };

export type ModuleGraphView = {
    getImporters(file: string): ReadonlySet<string>;
    resolveSpecifier(importer: string, specifier: string): Promise<ResolvedSpecifier>;
    readSource(file: string): string | undefined;
};

type BarrelEntrySpec =
    | { kind: 'star' }
    | { kind: 'namespace'; exportedName: string }
    | { kind: 'named'; exportedName: string; importedName: string };

type ParsedBarrelEntry = { specifier: string; spec: BarrelEntrySpec };
type ResolvedBarrelEntry = { targetPath: string; spec: BarrelEntrySpec };

type ParsedPureBarrel = {
    entries: readonly ResolvedBarrelEntry[];
    explicitExportNames: ReadonlySet<string>;
};

type StaticConsumerEdge =
    { kind: 'whole'; specifier: string } | { kind: 'named'; specifier: string; symbols: readonly string[] };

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

const VITEST_MODULE_METHODS = new Set(['mock', 'doMock', 'unmock', 'doUnmock', 'importActual', 'importMock']);
const AST_ERROR_FLAGS = ts.NodeFlags.ThisNodeHasError | ts.NodeFlags.ThisNodeOrAnySubNodesHasError;

function isEligibleJsTsFile(file: string): boolean {
    return !/\.d\.[cm]?ts$/u.test(file) && /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file);
}

const SCRIPT_KIND_BY_EXTENSION: Readonly<Record<string, ts.ScriptKind>> = {
    '.tsx': ts.ScriptKind.TSX,
    '.jsx': ts.ScriptKind.JSX,
    '.js': ts.ScriptKind.JS,
    '.mjs': ts.ScriptKind.JS,
    '.cjs': ts.ScriptKind.JS,
};

function scriptKindFor(file: string): ts.ScriptKind {
    return SCRIPT_KIND_BY_EXTENSION[file.slice(file.lastIndexOf('.'))] ?? ts.ScriptKind.TS;
}

function hasAstSyntaxError(node: ts.Node): boolean {
    return (node.flags & AST_ERROR_FLAGS) !== 0 || ts.forEachChild(node, hasAstSyntaxError) === true;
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

function hasQueryOrFragment(specifier: string): boolean {
    return specifier.includes('?') || specifier.includes('#');
}

function unwrapParens(expression: ts.Expression): ts.Expression {
    let current = expression;
    while (ts.isParenthesizedExpression(current)) {
        current = current.expression;
    }
    return current;
}

function extractBarrelExportEntries(statement: ts.ExportDeclaration): ParsedBarrelEntry[] | null {
    if (statement.moduleSpecifier === undefined || !ts.isStringLiteral(statement.moduleSpecifier)) {
        return null;
    }
    if (statement.isTypeOnly) {
        return [];
    }
    const specifier = statement.moduleSpecifier.text;
    if (hasQueryOrFragment(specifier)) {
        return null;
    }
    const { exportClause } = statement;
    if (exportClause === undefined) {
        return [{ specifier, spec: { kind: 'star' } }];
    }
    if (ts.isNamespaceExport(exportClause)) {
        return [{ specifier, spec: { kind: 'namespace', exportedName: exportClause.name.text } }];
    }
    if (exportClause.elements.length === 0) {
        return null;
    }
    const entries: ParsedBarrelEntry[] = [];
    for (const element of exportClause.elements) {
        if (!element.isTypeOnly) {
            const importedName = (element.propertyName ?? element.name).text;
            entries.push({ specifier, spec: { kind: 'named', exportedName: element.name.text, importedName } });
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
    const parsedEntries = sourceFile === undefined ? null : parsePureBarrelStatements(sourceFile);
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
        if (entry.spec.kind === 'named' || entry.spec.kind === 'namespace') {
            explicitExportNames.add(entry.spec.exportedName);
        }
        if (resolved.kind === 'local') {
            resolvedEntries.push({ targetPath: resolved.path, spec: entry.spec });
        }
    }
    return { entries: resolvedEntries, explicitExportNames };
}

function collectRuntimeSpecifiers(elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>): string[] {
    const symbols: string[] = [];
    for (const element of elements) {
        if (!element.isTypeOnly) {
            symbols.push((element.propertyName ?? element.name).text);
        }
    }
    return symbols;
}

function staticEdgeFromImport(statement: ts.ImportDeclaration): StaticConsumerEdge | undefined {
    if (isTypeOnlyImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
        return undefined;
    }
    const specifier = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (hasQueryOrFragment(specifier) || clause === undefined) {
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
        symbols.push(...collectRuntimeSpecifiers(clause.namedBindings.elements));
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
    if (hasQueryOrFragment(specifier) || exportClause === undefined || ts.isNamespaceExport(exportClause)) {
        return { kind: 'whole', specifier };
    }
    const { elements } = exportClause;
    if (elements.length > 0 && elements.every((element) => element.isTypeOnly)) {
        return undefined;
    }
    const symbols = collectRuntimeSpecifiers(elements);
    return symbols.length === 0 ? { kind: 'whole', specifier } : { kind: 'named', specifier, symbols };
}

function isVitestNamespace(expression: ts.Expression): boolean {
    const unwrapped = unwrapParens(expression);
    if (ts.isIdentifier(unwrapped)) {
        return unwrapped.text === 'vi' || unwrapped.text === 'vitest';
    }
    if (!ts.isPropertyAccessExpression(unwrapped)) {
        return false;
    }
    const root = unwrapParens(unwrapped.expression);
    return (
        ts.isIdentifier(root) &&
        root.text === 'globalThis' &&
        (unwrapped.name.text === 'vi' || unwrapped.name.text === 'vitest')
    );
}

function isImportMetaGlobCall(expression: ts.Expression): boolean {
    if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== 'glob') {
        return false;
    }
    const target = unwrapParens(expression.expression);
    return ts.isMetaProperty(target) && target.keywordToken === ts.SyntaxKind.ImportKeyword;
}

function isDynamicModuleCall(expression: ts.Expression): boolean {
    if (
        expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(expression) && expression.text === 'require')
    ) {
        return true;
    }
    return (
        ts.isPropertyAccessExpression(expression) &&
        VITEST_MODULE_METHODS.has(expression.name.text) &&
        isVitestNamespace(expression.expression)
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
        if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly) {
            const ref = node.moduleReference;
            if (ts.isExternalModuleReference(ref) && ts.isStringLiteralLike(ref.expression)) {
                dynamicSpecifiers.push(ref.expression.text);
            } else {
                hasOpaqueDynamicImport = true;
            }
        } else if (ts.isCallExpression(node)) {
            const callee = unwrapParens(node.expression);
            if (isImportMetaGlobCall(callee)) {
                hasOpaqueDynamicImport = true;
            } else if (isDynamicModuleCall(callee)) {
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

export type DynamicReferenceCheck = { hit: boolean; localTargets: readonly string[] };

async function inspectDynamicReferencesWithSummary(
    file: string,
    targets: ReadonlySet<string>,
    summary: ConsumerAstSummary,
    resolveSpecifier: (importer: string, specifier: string) => Promise<ResolvedSpecifier>
): Promise<DynamicReferenceCheck> {
    if (summary.failClosed || summary.hasOpaqueDynamicImport) {
        return { hit: true, localTargets: [] };
    }
    const localTargets: string[] = [];
    for (const specifier of summary.dynamicSpecifiers) {
        const resolved = await resolveSpecifier(file, specifier);
        if (resolved.kind === 'unresolved') {
            return { hit: true, localTargets };
        }
        if (resolved.kind === 'local') {
            if (targets.has(resolved.path)) {
                return { hit: true, localTargets };
            }
            localTargets.push(resolved.path);
        }
    }
    return { hit: false, localTargets };
}

export function inspectDynamicOrOpaqueReferences(
    file: string,
    targets: ReadonlySet<string>,
    graph: ModuleGraphView
): Promise<DynamicReferenceCheck> {
    const summary = buildConsumerAstSummary(file, graph.readSource(file));
    return inspectDynamicReferencesWithSummary(file, targets, summary, graph.resolveSpecifier);
}

export async function hasDynamicOrOpaqueReferenceToAny(
    file: string,
    targets: ReadonlySet<string>,
    graph: ModuleGraphView
): Promise<boolean> {
    return (await inspectDynamicOrOpaqueReferences(file, targets, graph)).hit;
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
    const dynamicCheck = await inspectDynamicReferencesWithSummary(
        consumerFile,
        new Set([targetBarrel]),
        summary,
        resolveCached
    );
    if (dynamicCheck.hit) {
        return { kind: 'whole' };
    }
    let matchedTarget = false;
    const referencedSymbols = new Set<string>();
    for (const edge of summary.staticEdges) {
        const resolved = await resolveCached(consumerFile, edge.specifier);
        if (resolved.kind === 'unresolved') {
            return { kind: 'whole' };
        }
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

function markSymbolDirty(state: DirtyState, symbolName: string): boolean {
    if (state.wholeFileDirty || state.dirtySymbols.has(symbolName)) {
        return false;
    }
    state.dirtySymbols.add(symbolName);
    return true;
}

function isBarrelSymbolDirty(barrel: ParsedPureBarrel, state: DirtyState, symbolName: string): boolean {
    return (
        state.wholeFileDirty ||
        state.dirtySymbols.has(symbolName) ||
        (state.wildcardDirty && !barrel.explicitExportNames.has(symbolName))
    );
}

function propagateStarEntry(importerState: DirtyState, sourceState: DirtyState): boolean {
    if (sourceState.wholeFileDirty || sourceState.wildcardDirty) {
        if (importerState.wholeFileDirty || importerState.wildcardDirty) {
            return false;
        }
        importerState.wildcardDirty = true;
        return true;
    }
    let grew = false;
    for (const symbolName of sourceState.dirtySymbols) {
        if (symbolName !== 'default' && markSymbolDirty(importerState, symbolName)) {
            grew = true;
        }
    }
    return grew;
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
        const { spec } = entry;
        if (spec.kind === 'named') {
            const symbolDirty =
                sourceState.wholeFileDirty ||
                (sourceBarrel !== null && isBarrelSymbolDirty(sourceBarrel, sourceState, spec.importedName));
            if (symbolDirty && markSymbolDirty(importerState, spec.exportedName)) {
                grew = true;
            }
        } else if (spec.kind === 'namespace') {
            const anyDirty =
                sourceState.wholeFileDirty || sourceState.wildcardDirty || sourceState.dirtySymbols.size > 0;
            if (anyDirty && markSymbolDirty(importerState, spec.exportedName)) {
                grew = true;
            }
        } else if (propagateStarEntry(importerState, sourceState)) {
            grew = true;
        }
    }
    return grew;
}

type PropagationContext = {
    graph: ModuleGraphView;
    dirtyStates: Map<string, DirtyState>;
    enqueue: (file: string) => void;
    resolveCached: (importer: string, specifier: string) => Promise<ResolvedSpecifier>;
    getPureBarrel: (file: string) => Promise<ParsedPureBarrel | null>;
    getConsumerSummary: (file: string) => ConsumerAstSummary;
};

function isConsumerUsageAffected(usage: ConsumerUsage, barrel: ParsedPureBarrel, state: DirtyState): boolean {
    if (usage.kind === 'whole') {
        return true;
    }
    for (const symbolName of usage.symbols) {
        if (isBarrelSymbolDirty(barrel, state, symbolName)) {
            return true;
        }
    }
    return false;
}

async function propagateFromDirtyFile(file: string, context: PropagationContext): Promise<void> {
    const fileState = context.dirtyStates.get(file);
    if (fileState === undefined) {
        return;
    }
    const fileBarrel = fileState.wholeFileDirty ? null : await context.getPureBarrel(file);
    for (const importer of context.graph.getImporters(file)) {
        const importerState = getOrCreateDirtyState(context.dirtyStates, importer);
        if (importerState.wholeFileDirty) {
            continue;
        }
        const importerBarrel = await context.getPureBarrel(importer);
        if (importerBarrel !== null) {
            if (propagateToBarrelImporter(importerBarrel, importerState, file, fileBarrel, fileState)) {
                context.enqueue(importer);
            }
            continue;
        }
        if (fileBarrel === null) {
            if (markWholeFileDirty(importerState)) {
                context.enqueue(importer);
            }
            continue;
        }
        const usage = await analyzeConsumerUsage(
            importer,
            file,
            context.getConsumerSummary(importer),
            context.resolveCached
        );
        if (isConsumerUsageAffected(usage, fileBarrel, fileState) && markWholeFileDirty(importerState)) {
            context.enqueue(importer);
        }
    }
}

function memoizeMap<KeyType, ValueType>(
    cache: Map<KeyType, ValueType>,
    key: KeyType,
    compute: () => ValueType
): ValueType {
    const existing = cache.get(key);
    if (existing !== undefined) {
        return existing;
    }
    const created = compute();
    cache.set(key, created);
    return created;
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
    const context: PropagationContext = {
        graph,
        dirtyStates,
        enqueue: (file) => {
            if (!inQueue.has(file)) {
                inQueue.add(file);
                queue.push(file);
            }
        },
        resolveCached: (importer, specifier) =>
            memoizeMap(resolveCache, `${importer}\0${specifier}`, () => graph.resolveSpecifier(importer, specifier)),
        getPureBarrel: (file) =>
            memoizeMap(barrelCache, file, () => resolvePureBarrel(file, graph, context.resolveCached)),
        getConsumerSummary: (file) =>
            memoizeMap(consumerCache, file, () => buildConsumerAstSummary(file, graph.readSource(file))),
    };

    for (const file of changedFiles) {
        if (markWholeFileDirty(getOrCreateDirtyState(dirtyStates, file))) {
            context.enqueue(file);
        }
    }
    for (let head = 0; head < queue.length; head += 1) {
        const file = queue[head];
        if (file !== undefined) {
            inQueue.delete(file);
            await propagateFromDirtyFile(file, context);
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
