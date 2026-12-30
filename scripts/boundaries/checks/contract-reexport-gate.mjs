import { relative, resolve } from 'node:path';

import { keyOf, sortRows } from './gate-rows.mjs';
import {
    createRepositoryTypeEnvironment,
    createRepositoryTypeProgram,
    moduleSpecifierText,
    normalizeFileName,
    resolveRepositoryModuleSpecifier,
    root,
    sourceFilePath,
    toPosixPath,
    ts,
    walkFiles,
} from './source-environment.mjs';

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
// A ports/ file holds a registered-port fill that only the composition root may reach.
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

export function collectContractReexportRows({ files, repositoryRoot, sourceFilesByPath, options, compilerHost }) {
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
