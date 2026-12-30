#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { configDefaults } from 'vitest/config';
import { resolveConfig } from 'vitest/node';

import {
    agentRootsToCheck,
    classifyExcludeGlobs,
    describeExcludeMirrorDrift,
    describeScopeVerdicts,
    findLeftoverFixtures,
    listFixtureDirectories,
    plantWorktreeFixture,
    requiredAgentRoots,
    type PlantedFixture,
} from './collectionScopeSupport.ts';
import {
    e2eSpecExcludeGlob,
    e2eSpecPattern,
    specFilePattern,
    vitestExcludePrefixes,
} from './vitestCollectionPatterns.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const collectableRoots = ['src', 'scripts', 'electron'] as const;

/** Directories the exclusions under test are responsible for: the required roots and any the mirror adds. */
const excludedWorktreeRoots = agentRootsToCheck(requiredAgentRoots, vitestExcludePrefixes);

const knownFileExcludeGlobs = [...configDefaults.exclude, e2eSpecExcludeGlob];

/** Directories a walk must not descend into, matching the config's `exclude`. */
const skippedDirectoryNames = new Set(['node_modules', 'dist', 'coverage', 'target']);

const skippedRelativePaths = new Set(['electron/out']);

function isCollectableSpec(relativePath: string): boolean {
    if (!specFilePattern.test(relativePath)) {
        return false;
    }
    return !e2eSpecPattern.test(relativePath);
}

function walkForSpecs(absoluteDirectory: string, found: string[]): void {
    let entries;
    try {
        entries = readdirSync(absoluteDirectory, { withFileTypes: true });
    } catch {
        return;
    }

    for (const entry of entries) {
        const absoluteEntry = join(absoluteDirectory, entry.name);
        if (entry.isDirectory()) {
            const relativeDirectory = relative(repoRoot, absoluteEntry).split(sep).join('/');
            if (skippedDirectoryNames.has(entry.name) || skippedRelativePaths.has(relativeDirectory)) {
                continue;
            }
            walkForSpecs(absoluteEntry, found);
            continue;
        }
        if (!entry.isFile()) {
            continue;
        }
        const relativePath = relative(repoRoot, absoluteEntry).split(sep).join('/');
        if (isCollectableSpec(relativePath)) {
            found.push(relativePath);
        }
    }
}

function enumerateSpecs(roots: readonly string[]): string[] {
    const found: string[] = [];
    for (const root of roots) {
        walkForSpecs(join(repoRoot, root), found);
    }
    return found.sort();
}

function collectWithVitest(): string[] {
    const stdout = execFileSync('pnpm', ['exec', 'vitest', 'list', '--filesOnly'], {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'inherit'],
    });
    return stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => specFilePattern.test(line))
        .sort();
}

function formatSample(paths: string[], limit = 5): string {
    const sample = paths.slice(0, limit).map((path) => `      ${path}`);
    if (paths.length > limit) {
        sample.push(`      … and ${paths.length - limit} more`);
    }
    return sample.join('\n');
}

async function readResolvedExclude(): Promise<string[]> {
    const config = await resolveConfig({ root: repoRoot });
    return config.test.exclude;
}

async function main(): Promise<number> {
    const failures: string[] = [];

    const leftoverBaseline = listFixtureDirectories(repoRoot, excludedWorktreeRoots);
    const fixtures: PlantedFixture[] = [];
    let collected: string[];
    try {
        for (const root of excludedWorktreeRoots) {
            fixtures.push(plantWorktreeFixture(repoRoot, root));
        }
        collected = collectWithVitest();
    } finally {
        for (const fixture of fixtures) {
            rmSync(fixture.directory, { recursive: true, force: true });
        }
    }

    const collectedSet = new Set(collected);
    const expected = enumerateSpecs(collectableRoots);
    const expectedSet = new Set(expected);
    const missing = expected.filter((path) => !collectedSet.has(path));
    const unexpected = collected.filter((path) => !expectedSet.has(path));

    if (missing.length === 0) {
        console.log(`  ✓ all ${expected.length} spec files under ${collectableRoots.join(', ')} were collected`);
    } else {
        failures.push(
            [
                `  ✗ ${missing.length} spec file(s) exist on disk but were not collected.`,
                '    An exclusion, a --dir, or an include allowlist is dropping specs that should run.',
                formatSample(missing),
            ].join('\n')
        );
    }

    if (unexpected.length === 0) {
        console.log('  ✓ nothing outside the collectable roots was collected');
    } else {
        failures.push(
            [
                `  ✗ ${unexpected.length} collected spec file(s) live outside ${collectableRoots.join(', ')}.`,
                '    Either exclude them in vite.config.ts, or add their root to collectableRoots here.',
                formatSample(unexpected),
            ].join('\n')
        );
    }

    const resolvedExclude = await readResolvedExclude();
    const scopeFailures = describeScopeVerdicts({
        mirrorDrift: describeExcludeMirrorDrift(resolvedExclude, knownFileExcludeGlobs, vitestExcludePrefixes),
        requiredRoots: requiredAgentRoots,
        mirrorPrefixes: vitestExcludePrefixes,
        configPrefixes: classifyExcludeGlobs(resolvedExclude, knownFileExcludeGlobs).prefixes,
        plantedFixtures: fixtures,
        collected,
    });
    if (scopeFailures.length === 0) {
        console.log(
            `  ✓ no spec under ${excludedWorktreeRoots.join(', ')} was collected (fixtures planted at ${fixtures.map((fixture) => fixture.specPath).join(', ')})`
        );
        console.log(
            `  ✓ every resolved exclude is a known glob or a prefix, the ${vitestExcludePrefixes.length} prefixes match vitestExcludePrefixes, and both agent roots are required`
        );
    } else {
        failures.push(scopeFailures.join('\n'));
    }

    const leftovers = findLeftoverFixtures(leftoverBaseline, listFixtureDirectories(repoRoot, excludedWorktreeRoots));
    if (leftovers.length === 0) {
        console.log('  ✓ no collection-scope-guard fixture remains under the planted roots');
    } else {
        failures.push(['  ✗ the run left fixture directories behind:', formatSample(leftovers)].join('\n'));
    }

    if (failures.length > 0) {
        console.error('\nvitest collection scope: DRIFT\n');
        console.error(failures.join('\n\n'));
        console.error('');
        return 1;
    }

    console.log(`\nvitest collection scope: OK (${collected.length} spec files)`);
    return 0;
}

process.exit(await main());
