import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { posix, relative, resolve } from 'node:path';

import {
    WARNING_CENSUS_PATH,
    classifyWarningRows,
    collectWarningReferences,
    judgeWarningCensus,
    parseWarningCensus,
    selectWarningReferenceSources,
    warningCensusText,
} from '../dependency-warning-census.mjs';
import {
    comparePaths,
    createRepositoryTypeEnvironment,
    resolveRepositoryModuleSpecifier,
    root,
    sourceFilePath,
    toPosixPath,
    walkFiles,
} from './source-environment.mjs';

// Scan only the checked-in ui-scripts source, never other lanes or worktrees.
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

export function currentWarningCensusRows(cruise, repositoryRoot) {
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

export function readWarningCensus(repositoryRoot) {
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

export function writeWarningCensus(rows, repositoryRoot = root) {
    const text = warningCensusText(rows);
    parseWarningCensus(text);
    writeFileSync(resolve(repositoryRoot, WARNING_CENSUS_PATH), text);
    console.log(`Wrote ${rows.length} warning census row(s) to ${WARNING_CENSUS_PATH}`);
}
