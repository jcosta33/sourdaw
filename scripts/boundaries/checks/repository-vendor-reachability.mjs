import {
    addToSetMap,
    entityNameRoot,
    isExternalDeclarationFile,
    isPrivateMember,
    isRepositorySourceFile,
    isTypeScriptLibraryFile,
    moduleSpecifierText,
    normalizeFileName,
    repositoryRelativePath,
    resolveRepositoryModuleSpecifier,
    ts,
} from './source-environment.mjs';
import {
    addStarProxyRecords,
    collectExportRecords,
    collectSyntaxVendorModules,
    collectVendorMetadata,
    createRepositoryTypeContext,
    moduleExportSymbols,
    recordsForName,
    symbolForRecord,
    vendorModulesForFile,
} from './repository-export-graph.mjs';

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

export function findRepositoryConsumerPaths(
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
    // outside the source tree. Skipping those signatures would lose the only route to a Tauri type carried by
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

export function collectRepositoryTauriTypeFindings(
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
