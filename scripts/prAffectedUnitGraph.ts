/**
 * Thin adapter over Vitest's public programmatic API for the affected-unit planner.
 *
 * From one affected query it answers "which v1 src unit specs does Vitest's resolved module
 * graph relate to these changed paths?", "which repo files can affect those specs?", and
 * "what is the v1-eligible spec denominator?". Rendering, classification, budgets and manifest
 * validation are owned elsewhere.
 */

import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, relative, resolve, sep } from 'node:path';

import { e2eSpecPattern, specFilePattern } from './vitestCollectionPatterns.ts';
import { UNIT_SHARD_EXCLUDED_SPECS } from './vitestUnitShardExclusions.ts';

import type { TestSpecification, VCSProvider } from 'vitest/node';

/** The only source root v1 selects unit specs from. */
export const V1_UNIT_SPEC_ROOT = 'src/';

const STYLESHEET_READER = 'src/styles/testing/readStylesheet.ts';

function isStylesheetInput(path: string): boolean {
    return path.startsWith('src/styles/') && path.endsWith('.css');
}

/**
 * Unit specs the existing static job already runs on every applicable PR. Keeping them out of
 * the denominator stops the affected job from double-running them or claiming them as skipped.
 */
export const EXISTING_RUNNER_EXCLUDED_UNIT_SPECS: readonly string[] = UNIT_SHARD_EXCLUDED_SPECS.filter((spec) =>
    spec.startsWith(V1_UNIT_SPEC_ROOT)
);

export type AffectedUnitEngineVersions = { vitest: string; vite: string };

export type AffectedUnitGraphSelection = {
    selectedSpecs: string[];
    dependencyIndex: string[];
};

/** Whether `path` is a repo-relative v1 selectable unit spec. */
export function isV1UnitSpecPath(path: string): boolean {
    return (
        path.startsWith(V1_UNIT_SPEC_ROOT) &&
        specFilePattern.test(path) &&
        !e2eSpecPattern.test(path) &&
        !EXISTING_RUNNER_EXCLUDED_UNIT_SPECS.includes(path)
    );
}

export type AffectedUnitGraph = {
    totalUnitSpecs: number;
    unitSpecs: readonly string[];
    engineVersions: AffectedUnitEngineVersions;
    /** Resolved Vite config files and their transitive imports; a change here fails closed to full. */
    configDependencies: readonly string[];
    /** One affected query for all changed paths, with the dependency index scoped to v1 specs. */
    selectAffected(paths: readonly string[]): Promise<AffectedUnitGraphSelection>;
    close(): Promise<void>;
};

export function readAffectedUnitEngineVersions(): AffectedUnitEngineVersions {
    const require = createRequire(import.meta.url);
    const versionOf = (packageName: string): string => {
        const packageJson: unknown = require(`${packageName}/package.json`);
        if (packageJson === null || typeof packageJson !== 'object') {
            throw new Error(`${packageName}/package.json is not an object`);
        }
        const version = (packageJson as { version?: unknown }).version;
        if (typeof version !== 'string' || version === '') {
            throw new Error(`${packageName}/package.json has no version string`);
        }
        return version;
    };
    return { vitest: versionOf('vitest'), vite: versionOf('vite') };
}

function isSafeRelativePath(path: string): boolean {
    return path !== '' && path !== '..' && !path.startsWith('../') && !isAbsolute(path);
}

function toRepoRelative(root: string, canonicalRoot: string, moduleId: string): string | undefined {
    if (!isAbsolute(moduleId)) {
        return undefined;
    }
    const direct = relative(root, moduleId).split(sep).join('/');
    if (isSafeRelativePath(direct)) {
        return direct;
    }
    // A tmpdir on macOS can be spelled through a symlink; compare real paths before rejecting.
    const canonical = relative(canonicalRoot, realpathSync(moduleId)).split(sep).join('/');
    return isSafeRelativePath(canonical) ? canonical : undefined;
}

function v1SpecsFrom(
    root: string,
    canonicalRoot: string,
    specifications: readonly Pick<TestSpecification, 'moduleId'>[]
): string[] {
    const paths = new Set<string>();
    for (const specification of specifications) {
        const path = toRepoRelative(root, canonicalRoot, specification.moduleId);
        if (path !== undefined && isV1UnitSpecPath(path)) {
            paths.add(path);
        }
    }
    return [...paths].sort();
}

function assertSpecFilterPopulation(
    root: string,
    canonicalRoot: string,
    specifications: readonly Pick<TestSpecification, 'moduleId'>[],
    unitSpecs: readonly string[]
): void {
    const matched = new Set<string>();
    for (const specification of specifications) {
        const path = toRepoRelative(root, canonicalRoot, specification.moduleId);
        if (path === undefined) {
            throw new Error(
                `affected-unit spec filters matched a spec outside the checkout: ${specification.moduleId}`
            );
        }
        matched.add(path);
    }
    if (matched.size !== unitSpecs.length) {
        throw new Error(
            `affected-unit spec filters matched ${matched.size} specs; expected ${unitSpecs.length} collected v1 specs`
        );
    }
    for (const spec of unitSpecs) {
        if (!matched.has(spec)) {
            throw new Error(`affected-unit spec filters omitted collected v1 spec ${JSON.stringify(spec)}`);
        }
    }
}

function repoRelativePaths(root: string, canonicalRoot: string, dependencies: readonly string[]): string[] {
    const paths = new Set<string>();
    for (const dependency of dependencies) {
        const path = toRepoRelative(root, canonicalRoot, dependency);
        if (path !== undefined && isSafeRelativePath(path)) {
            paths.add(path);
        }
    }
    return [...paths].sort();
}

function relatedAbsolute(canonicalRoot: string, repoPath: string): string {
    if (repoPath === '' || repoPath.startsWith('/') || repoPath.includes('\\') || repoPath.split('/').includes('..')) {
        throw new Error(`Related path is not a safe repo-relative path: ${repoPath}`);
    }
    const absolute = resolve(canonicalRoot, repoPath);
    const back = relative(canonicalRoot, absolute).split(sep).join('/');
    if (back !== repoPath) {
        throw new Error(`Related path resolves outside the checkout: ${repoPath}`);
    }
    return absolute.split(sep).join('/');
}

type AffectedQueryState = {
    changedPaths: string[];
    dependencyFiles: string[] | undefined;
    providerRan: boolean;
    dependenciesCaptured: boolean;
};

export async function openAffectedUnitGraph(root: string): Promise<AffectedUnitGraph> {
    const { createVitest } = await import('vitest/node');
    const queryState: AffectedQueryState = {
        changedPaths: [],
        dependencyFiles: undefined,
        providerRan: false,
        dependenciesCaptured: false,
    };
    // Read callback-mutated state through functions so control-flow narrowing cannot discard the guards.
    const hasProviderRun = (): boolean => queryState.providerRan;
    const readDependencyFiles = (): string[] | undefined => queryState.dependencyFiles;
    const vcsProvider: VCSProvider = {
        findChangedFiles: async ({ resolver }) => {
            if (queryState.dependenciesCaptured) {
                throw new Error('affected-unit graph requested dependencies more than once');
            }
            queryState.dependenciesCaptured = true;
            const dependencies = await resolver.getDependencies();
            queryState.dependencyFiles = dependencies.map((dependency) => dependency.file);
            queryState.providerRan = true;
            return queryState.changedPaths;
        },
    };
    const vitest = await createVitest({
        root,
        watch: false,
        changed: true,
        experimental: {
            vcsProvider,
            // The dependency index must come from the resolved graph, not a recorded cache.
            recordDependencies: false,
        },
    });
    try {
        const canonicalRoot = realpathSync(root);
        const collected = await vitest.globTestSpecifications();
        const unitSpecs = v1SpecsFrom(root, canonicalRoot, collected);
        const configDependencies = repoRelativePaths(root, canonicalRoot, [
            ...vitest.vite.config.configFileDependencies,
            ...vitest.projects.flatMap((project) => project.vite.config.configFileDependencies),
        ]);
        const selectAffected = async (paths: readonly string[]): Promise<AffectedUnitGraphSelection> => {
            if (paths.length === 0) {
                return { selectedSpecs: [], dependencyIndex: [] };
            }
            if (unitSpecs.length === 0) {
                // An unfiltered query would include specs outside the v1 unit population.
                return { selectedSpecs: [], dependencyIndex: [] };
            }

            const filters = new Set<string>();
            for (const spec of unitSpecs) {
                filters.add(resolve(root, spec).split(sep).join('/'));
                filters.add(resolve(canonicalRoot, spec).split(sep).join('/'));
            }
            const filterPaths = [...filters];
            const matchedSpecifications = await vitest.globTestSpecifications(filterPaths);
            assertSpecFilterPopulation(root, canonicalRoot, matchedSpecifications, unitSpecs);

            const changedStylesheets = paths.filter(isStylesheetInput);
            const relatedPaths = new Set(paths);
            if (changedStylesheets.length > 0) {
                relatedPaths.add(STYLESHEET_READER);
            }
            queryState.changedPaths = Array.from(relatedPaths, (path) => relatedAbsolute(canonicalRoot, path));
            queryState.dependencyFiles = undefined;
            queryState.providerRan = false;
            queryState.dependenciesCaptured = false;
            vitest.config.related = undefined;

            const specifications = await vitest.getRelevantTestSpecifications(filterPaths);
            if (!hasProviderRun()) {
                throw new Error(
                    'Vitest did not call the affected-unit VCS provider; refusing to trust an empty affected selection'
                );
            }
            const dependencyFiles = readDependencyFiles();
            if (dependencyFiles === undefined) {
                throw new Error('Vitest ran the affected-unit VCS provider without dependency files');
            }
            const dependencyIndex = new Set(repoRelativePaths(root, canonicalRoot, dependencyFiles));
            if (dependencyIndex.has(STYLESHEET_READER)) {
                for (const path of changedStylesheets) {
                    dependencyIndex.add(path);
                }
            }
            return {
                selectedSpecs: v1SpecsFrom(root, canonicalRoot, specifications),
                dependencyIndex: [...dependencyIndex].sort(),
            };
        };
        return {
            totalUnitSpecs: unitSpecs.length,
            unitSpecs,
            engineVersions: readAffectedUnitEngineVersions(),
            configDependencies,
            selectAffected,
            close: async () => {
                await vitest.close();
            },
        };
    } catch (error) {
        await vitest.close();
        throw error;
    }
}
