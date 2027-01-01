import {
    addToSetMap,
    bindingIdentifiers,
    desktopBridgeModulePath,
    entityNameRoot,
    hasModifier,
    isExternalDeclarationFile,
    isNamedDeclaration,
    isPrivateMember,
    isRepositorySourceFile,
    isTypeScriptLibraryFile,
    moduleSpecifierText,
    normalizeFileName,
    repositoryRelativePath,
    resolveRepositoryModuleSpecifier,
    symbolAtLocation,
    ts,
} from './source-environment.mjs';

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

export function createRepositoryTypeContext(repositoryRoot, program, environment) {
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

export function collectSyntaxVendorModules(context, node, sourceFile, { includeImplementation = false } = {}) {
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

export function collectVendorMetadata(context, sourceFiles) {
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

export function vendorModulesForFile(context, fileName) {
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

export function collectExportRecords(context, sourceFile) {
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

export function moduleExportSymbols(context, fileName) {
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

export function recordsForName(context, fileName, exportedName) {
    return (context.recordsByFile.get(normalizeFileName(fileName)) ?? []).filter(
        (record) => record.exportedName === exportedName
    );
}

export function addStarProxyRecords(context) {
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

export function symbolForRecord(context, record, seenRecords = new Set()) {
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
