#!/usr/bin/env node
/**
 * The collection-scope check proves that a bare `vitest run` at the repo root
 * collects the main tree's specs and nothing else.
 *
 * Why this exists. The root Vitest config excluded an older agent-worktree
 * location in order to keep local agent worktrees out of the run. Agent worktrees
 * later moved to their own root, and the exclusion did not follow. The pattern
 * matched nothing for four months, and nothing noticed, because a config
 * exclusion has no verdict of its own — it just quietly stops applying. Measured
 * on a machine with 18 live lanes, the root run collected 62,745 spec files
 * instead of 3,269: a lane's own verification was running seventeen other lanes'
 * code, which is how one lane ends up reporting another lane's failing spec as
 * its own.
 *
 * How it can fail. Independent verdicts, none of them vacuous:
 *
 *  1. **Absence, with the subject planted.** The check writes a real spec file into
 *     a throwaway directory under every excluded agent prefix in `vitestExcludePrefixes`
 *     and under `requiredAgentRoots` before collecting, so each "no worktree paths
 *     were collected" assertion always has something it could have caught. A root
 *     with no planted fixture fails naming it. `requiredAgentRoots` is declared
 *     apart from the mirror, so removing an agent root from both the config and the
 *     mirror fails naming the root instead of passing. A clean clone has no
 *     worktrees; without the fixture this assertion would pass by having nothing to
 *     look at — a green verdict over an empty population.
 *  2. **Presence, from an independent source.** The collected set is compared for
 *     exact equality against a filesystem walk of the collectable roots below. The
 *     two sides are sourced differently — vitest's glob resolution versus a plain
 *     directory walk — so neither can launder the other. This side is what
 *     reds if an over-broad exclusion, or a `--dir` / `include` allowlist, silently
 *     drops specs that used to run: the tooling test suite holds four of them and
 *     lives outside the main source tree.
 *  3. **Registry, not list.** `collectableRoots` is the enumeration. A spec added
 *     anywhere inside a declared root is covered automatically; a new root is a
 *     deliberate edit here, and until it is made the equality fails loudly rather
 *     than the specs silently not running.
 *  4. **Exclude mirror, from the resolved config.** `vitestExcludePrefixes` is the
 *     hand-kept mirror of the directory prefixes in the root Vitest config's
 *     `exclude`. Every resolved `exclude` entry must be a known file-level glob
 *     (`configDefaults.exclude` or `e2eSpecExcludeGlob`) or a `<dir>/**` prefix, and
 *     the prefixes must equal the mirror. An entry of any other shape, or a prefix
 *     on one side only, reds naming it.
 *  5. **Fixture cleanup, observed.** After the run no fixture directory the run
 *     created may remain under a planted root.
 *
 * Exit code 0 = collection scope is correct, 1 = drift (with a per-check report).
 */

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

/**
 * Directories a root `vitest run` is meant to collect from. This is the population
 * the equality check enumerates; it is not a sample.
 *
 * End-to-end specs are deliberately absent — those are Playwright specs, excluded
 * by the root Vitest config and run by the Playwright suite.
 */
const collectableRoots = ['src', 'scripts', 'electron'] as const;

/** Directories the exclusions under test are responsible for: the required roots and any the mirror adds. */
const excludedWorktreeRoots = agentRootsToCheck(requiredAgentRoots, vitestExcludePrefixes);

/** File-level globs the root Vitest config adds to `exclude` that are not directory prefixes. */
const knownFileExcludeGlobs = [...configDefaults.exclude, e2eSpecExcludeGlob];

/** Directories a walk must not descend into, matching the config's `exclude`. */
const skippedDirectories = new Set(['node_modules', 'dist', 'coverage', 'target']);

/**
 * Build output the config excludes by path rather than by name. The desktop dev
 * build compiles the Electron shell, specs included, into its build output, so
 * without this the walk and the run would both pick up a second, compiled copy of
 * every Electron spec on any machine that has run the shell.
 */
const skippedPaths = new Set(['electron/out']);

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
            if (skippedDirectories.has(entry.name) || skippedPaths.has(relativeDirectory)) {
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
    // 2. Presence, from an independent source.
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

    // 1 and 4. Agent-root absence with the subject planted, and the exclude mirror from the resolved config.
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

    // 5. Fixture cleanup, observed.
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
