import { createRequire } from 'node:module';
import { relative, resolve } from 'node:path';

import { collectContractReexportRows } from './contract-reexport-gate.mjs';
import { collectRepositoryTauriTypeFindings, findRepositoryConsumerPaths } from './repository-vendor-reachability.mjs';
import {
    commonJsRuntimeNames,
    comparePaths,
    createRepositoryTypeEnvironment,
    createRepositoryTypeProgram,
    globalObjectNames,
    hidesSourceFromTheWalk,
    isAmbientIdentifier,
    isDeclarationNamePosition,
    isMemberNamePosition,
    isRepositorySourceFile,
    normalizeFileName,
    nonProductionSegment,
    repositoryRelativePath,
    root,
    sourceFilePath,
    specFilePath,
    toPosixPath,
    ts,
    walkFiles,
} from './source-environment.mjs';

const require = createRequire(import.meta.url);
const { MODEL_PATH_PREFIX, MODEL_SUPPORT_BARREL_PATH, MODEL_TEST_SUPPORT_PATH } =
    require('../dependency-cruiser.shared.cjs');

const commonJsSurfaceReason = 'CommonJS module, exports, and require are not available under src';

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

// The source tree is `"type": "module"` and contains no CommonJS: no `module.exports`, no `require`, and its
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
export function buildStaticGuardState(repositoryRoot) {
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
