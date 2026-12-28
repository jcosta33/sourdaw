/**
 * Thin adapter over Vitest's public programmatic API for the affected-unit planner.
 *
 * It only answers "which v1 src unit specs does Vitest's resolved module graph relate to these
 * changed paths?" and "what is the v1-eligible spec denominator?". Rendering, classification,
 * budgets and manifest validation belong to `prAffectedUnitPlan.ts`.
 */

import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, relative, resolve, sep } from 'node:path';

import { e2eSpecPattern, specFilePattern } from './vitestCollectionPatterns.ts';
import { UNIT_SHARD_EXCLUDED_SPECS } from './vitestUnitShardExclusions.ts';

import type { TestSpecification } from 'vitest/node';

/** The only source root v1 selects unit specs from. */
export const V1_UNIT_SPEC_ROOT = 'src/';

/**
 * Unit specs the existing static job already runs on every applicable PR. Keeping them out of
 * the denominator stops the affected job from double-running them or claiming them as skipped.
 */
export const EXISTING_RUNNER_EXCLUDED_UNIT_SPECS: readonly string[] = UNIT_SHARD_EXCLUDED_SPECS.filter((spec) =>
    spec.startsWith(V1_UNIT_SPEC_ROOT)
);

export type AffectedUnitEngineVersions = { vitest: string; vite: string };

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
    /** One unfiltered related query for all changed paths, to warm the module graph once. */
    selectForPaths(paths: readonly string[]): Promise<string[]>;
    /** Reuse the same warm instance to check one changed source path. */
    selectForPath(path: string): Promise<string[]>;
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

function configDependencyPaths(root: string, canonicalRoot: string, dependencies: readonly string[]): string[] {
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

export async function openAffectedUnitGraph(root: string): Promise<AffectedUnitGraph> {
    const { createVitest } = await import('vitest/node');
    const vitest = await createVitest({ root, watch: false, related: [] });
    try {
        const canonicalRoot = realpathSync(root);
        const collected = await vitest.globTestSpecifications();
        const unitSpecs = v1SpecsFrom(root, canonicalRoot, collected);
        const configDependencies = configDependencyPaths(root, canonicalRoot, [
            ...vitest.vite.config.configFileDependencies,
            ...vitest.projects.flatMap((project) => project.vite.config.configFileDependencies),
        ]);
        const select = async (paths: readonly string[]): Promise<string[]> => {
            if (paths.length === 0) {
                return [];
            }
            vitest.config.related = paths.map((path) => relatedAbsolute(canonicalRoot, path));
            const specifications = await vitest.getRelevantTestSpecifications();
            return v1SpecsFrom(root, canonicalRoot, specifications);
        };
        return {
            totalUnitSpecs: unitSpecs.length,
            unitSpecs,
            engineVersions: readAffectedUnitEngineVersions(),
            configDependencies,
            selectForPaths: select,
            selectForPath: (path) => select([path]),
            close: async () => {
                await vitest.close();
            },
        };
    } catch (error) {
        await vitest.close();
        throw error;
    }
}
