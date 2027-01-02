/**
 * Thin adapter over Vitest's public programmatic API for the affected-unit planner.
 *
 * From one affected query it answers "which v1 src unit specs does Vitest's resolved module
 * graph relate to these changed paths?", "which repo files can affect those specs?", and
 * "what is the v1-eligible spec denominator?". Rendering, classification, budgets and manifest
 * validation are owned elsewhere.
 */

import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
    hasDynamicOrOpaqueReferenceToAny,
    propagateSymbolAwareAffectedFiles,
    type ModuleGraphView,
    type ResolvedSpecifier,
} from './prAffectedUnitBarrelSymbols.ts';
import { e2eSpecPattern, specFilePattern } from './vitestCollectionPatterns.ts';
import { UNIT_SHARD_EXCLUDED_SPECS } from './vitestUnitShardExclusions.ts';

import type { TestSpecification, VCSProvider } from 'vitest/node';

/** The original v1 source root; retained for exports alongside AFFECTED_UNIT_SPEC_ROOTS. */
export const V1_UNIT_SPEC_ROOT = 'src/';

/** Source roots selectable by the affected-unit planner. */
export const AFFECTED_UNIT_SPEC_ROOTS: readonly string[] = [V1_UNIT_SPEC_ROOT, 'scripts/'];

export function isAffectedUnitSpecRootPath(path: string): boolean {
    return AFFECTED_UNIT_SPEC_ROOTS.some((root) => path.startsWith(root));
}

const STYLESHEET_READER = 'src/styles/testing/readStylesheet.ts';

function isStylesheetInput(path: string): boolean {
    return path.startsWith('src/styles/') && path.endsWith('.css');
}

/**
 * Unit specs the existing static job already runs on every applicable PR. Keeping them out of
 * the denominator stops the affected job from double-running them or claiming them as skipped.
 */
export const EXISTING_RUNNER_EXCLUDED_UNIT_SPECS: readonly string[] =
    UNIT_SHARD_EXCLUDED_SPECS.filter(isAffectedUnitSpecRootPath);

export type AffectedUnitEngineVersions = { vitest: string; vite: string };

export type AffectedUnitGraphSelection = {
    selectedSpecs: string[];
    dependencyIndex: string[];
};

/** Whether `path` is a repo-relative selectable unit spec. */
export function isV1UnitSpecPath(path: string): boolean {
    return (
        isAffectedUnitSpecRootPath(path) &&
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

type VitestInstance = Awaited<ReturnType<typeof import('vitest/node').createVitest>>;
type VitestProject = VitestInstance['projects'][number];
type ProjectEnvironment = VitestProject['vite']['environments'][string];

const BUILTIN_VITEST_ENVIRONMENTS = new Set(['node', 'jsdom', 'happy-dom', 'edge-runtime']);
const VITEST_ENV_DOCBLOCK_PATTERN = /@vitest-environment\s+([^\s*/]+)/u;

function isExpectedFsLookupError(error: unknown): boolean {
    if (!(error instanceof Error) || !('code' in error)) {
        return false;
    }
    const { code } = error;
    return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR' || code === 'EACCES';
}

function cleanModuleId(id: string): string | undefined {
    if (id.startsWith('\0')) {
        return undefined;
    }
    return id.replace(/[?#].*$/u, '');
}

function toRepoRelativeClean(root: string, canonicalRoot: string, rawId: string): string | undefined {
    const cleaned = cleanModuleId(rawId);
    if (cleaned === undefined || !isAbsolute(cleaned)) {
        return undefined;
    }
    const direct = relative(root, cleaned).split(sep).join('/');
    if (isSafeRelativePath(direct)) {
        return direct;
    }
    try {
        if (lstatSync(cleaned, { throwIfNoEntry: false }) === undefined) {
            return undefined;
        }
        const canonical = relative(canonicalRoot, realpathSync(cleaned)).split(sep).join('/');
        return isSafeRelativePath(canonical) ? canonical : undefined;
    } catch (error) {
        if (isExpectedFsLookupError(error)) {
            return undefined;
        }
        throw error;
    }
}

function collectProjectRootFiles(
    root: string,
    canonicalRoot: string,
    projects: readonly VitestProject[]
): Set<string> {
    const rootFiles = new Set<string>();
    for (const project of projects) {
        const { config } = project;
        const globalSetup = Array.isArray(config.globalSetup) ? config.globalSetup : [config.globalSetup];
        const candidates: (string | undefined)[] = [
            ...globalSetup,
            ...config.setupFiles,
            ...config.snapshotSerializers,
            config.runner,
            config.snapshotEnvironment,
            typeof config.diff === 'string' ? config.diff : undefined,
        ];
        if (config.environment !== '' && !BUILTIN_VITEST_ENVIRONMENTS.has(config.environment)) {
            if (config.environment.startsWith('.') || isAbsolute(config.environment)) {
                candidates.push(resolve(project.config.root, config.environment));
            }
        }
        for (const entry of candidates) {
            if (entry === undefined || entry === '') {
                continue;
            }
            const normalized = toRepoRelativeClean(root, canonicalRoot, entry);
            if (normalized !== undefined) {
                rootFiles.add(normalized);
            }
        }
    }
    return rootFiles;
}

function hasGlobalFailClosedInput(relatedPaths: ReadonlySet<string>, configDependencies: readonly string[]): boolean {
    const configDependencySet = new Set(configDependencies);
    for (const path of relatedPaths) {
        if (configDependencySet.has(path)) {
            return true;
        }
        const name = basename(path);
        if (name.startsWith('.env') || path.endsWith('.snap') || path.split('/').includes('__mocks__')) {
            return true;
        }
    }
    return false;
}

function hasCustomEnvironmentDocblock(file: string, graphView: ModuleGraphView): boolean {
    const source = graphView.readSource(file);
    if (source === undefined) {
        return true;
    }
    const match = VITEST_ENV_DOCBLOCK_PATTERN.exec(source);
    if (match === null) {
        return false;
    }
    const environmentName = match[1];
    return environmentName === undefined || !BUILTIN_VITEST_ENVIRONMENTS.has(environmentName);
}

function addMapSetEntry<KeyType, ValueType>(map: Map<KeyType, Set<ValueType>>, key: KeyType, value: ValueType): void {
    let entries = map.get(key);
    if (entries === undefined) {
        entries = new Set();
        map.set(key, entries);
    }
    entries.add(value);
}

function nodeRepoPath(
    root: string,
    canonicalRoot: string,
    node: { file: string | null; id: string | null }
): string | undefined {
    const raw = node.file ?? node.id;
    return raw === null ? undefined : toRepoRelativeClean(root, canonicalRoot, raw);
}

function collectEnvironmentEdges(
    root: string,
    canonicalRoot: string,
    environment: ProjectEnvironment,
    importersByFile: Map<string, Set<string>>,
    environmentsByFile: Map<string, Set<ProjectEnvironment>>
): void {
    for (const moduleNode of environment.moduleGraph.idToModuleMap.values()) {
        const filePath = nodeRepoPath(root, canonicalRoot, moduleNode);
        if (filePath === undefined) {
            continue;
        }
        addMapSetEntry(environmentsByFile, filePath, environment);
        for (const importerNode of moduleNode.importers) {
            const importerPath = nodeRepoPath(root, canonicalRoot, importerNode);
            if (importerPath !== undefined && importerPath !== filePath) {
                addMapSetEntry(importersByFile, filePath, importerPath);
                addMapSetEntry(environmentsByFile, importerPath, environment);
            }
        }
        for (const importedNode of moduleNode.importedModules) {
            const importedPath = nodeRepoPath(root, canonicalRoot, importedNode);
            if (importedPath !== undefined && importedPath !== filePath) {
                addMapSetEntry(importersByFile, importedPath, filePath);
            }
        }
    }
}

async function resolveWithEnvironments(
    root: string,
    canonicalRoot: string,
    importer: string,
    specifier: string,
    environmentsByFile: ReadonlyMap<string, ReadonlySet<ProjectEnvironment>>,
    allEnvironments: readonly ProjectEnvironment[]
): Promise<ResolvedSpecifier> {
    const importerAbs = resolve(canonicalRoot, importer).split(sep).join('/');
    const preferred = environmentsByFile.get(importer);
    const candidates =
        preferred === undefined
            ? allEnvironments
            : [...preferred, ...allEnvironments.filter((environment) => !preferred.has(environment))];
    for (const environment of candidates) {
        let resolved = null;
        try {
            resolved = await environment.pluginContainer.resolveId(specifier, importerAbs);
        } catch (error) {
            if (error instanceof Error) {
                return { kind: 'unresolved' };
            }
            throw error;
        }
        if (resolved === null) {
            continue;
        }
        if (resolved.external === true || resolved.external === 'absolute' || resolved.external === 'relative') {
            return { kind: 'external' };
        }
        const cleaned = cleanModuleId(resolved.id);
        if (cleaned === undefined || cleaned.split(sep).join('/').includes('/node_modules/')) {
            return { kind: 'external' };
        }
        const localPath = toRepoRelativeClean(root, canonicalRoot, cleaned);
        return localPath === undefined ? { kind: 'external' } : { kind: 'local', path: localPath };
    }
    return specifier.startsWith('node:') ? { kind: 'external' } : { kind: 'unresolved' };
}

function buildVitestModuleGraphView(
    root: string,
    canonicalRoot: string,
    projects: readonly VitestProject[]
): ModuleGraphView {
    const importersByFile = new Map<string, Set<string>>();
    const environmentsByFile = new Map<string, Set<ProjectEnvironment>>();
    const allEnvironments: ProjectEnvironment[] = [];
    const seenEnvironments = new Set<ProjectEnvironment>();

    for (const project of projects) {
        for (const environment of Object.values(project.vite.environments)) {
            if (!seenEnvironments.has(environment)) {
                seenEnvironments.add(environment);
                allEnvironments.push(environment);
            }
            collectEnvironmentEdges(root, canonicalRoot, environment, importersByFile, environmentsByFile);
        }
    }

    const emptyImporters = new Set<string>();
    const resolutionCache = new Map<string, Promise<ResolvedSpecifier>>();
    return {
        getImporters: (file: string) => importersByFile.get(file) ?? emptyImporters,
        resolveSpecifier: (importer: string, specifier: string) => {
            const cacheKey = `${importer}\0${specifier}`;
            const cached = resolutionCache.get(cacheKey);
            if (cached !== undefined) {
                return cached;
            }
            const pending = resolveWithEnvironments(
                root,
                canonicalRoot,
                importer,
                specifier,
                environmentsByFile,
                allEnvironments
            );
            resolutionCache.set(cacheKey, pending);
            return pending;
        },
        readSource: (file: string) => {
            const filePath = join(canonicalRoot, file);
            try {
                if (lstatSync(filePath, { throwIfNoEntry: false })?.isFile() !== true) {
                    return undefined;
                }
                return readFileSync(filePath, 'utf8');
            } catch (error) {
                if (isExpectedFsLookupError(error)) {
                    return undefined;
                }
                throw error;
            }
        },
    };
}

async function pruneSelectedSpecs(
    root: string,
    canonicalRoot: string,
    vitest: VitestInstance,
    configDependencies: readonly string[],
    relatedPaths: ReadonlySet<string>,
    vitestSelectedSpecs: string[]
): Promise<string[]> {
    if (vitestSelectedSpecs.length === 0 || hasGlobalFailClosedInput(relatedPaths, configDependencies)) {
        return vitestSelectedSpecs;
    }
    const hasDeletedInput = [...relatedPaths].some(
        (path) => lstatSync(join(canonicalRoot, path), { throwIfNoEntry: false }) === undefined
    );
    if (hasDeletedInput) {
        return vitestSelectedSpecs;
    }
    const projectRootFiles = collectProjectRootFiles(root, canonicalRoot, vitest.projects);
    const graphView = buildVitestModuleGraphView(root, canonicalRoot, vitest.projects);
    const affectedFiles = await propagateSymbolAwareAffectedFiles([...relatedPaths], graphView);
    for (const rootFile of projectRootFiles) {
        if (
            affectedFiles.has(rootFile) ||
            (await hasDynamicOrOpaqueReferenceToAny(rootFile, affectedFiles, graphView))
        ) {
            return vitestSelectedSpecs;
        }
    }
    const retained: string[] = [];
    for (const spec of vitestSelectedSpecs) {
        if (
            affectedFiles.has(spec) ||
            hasCustomEnvironmentDocblock(spec, graphView) ||
            (await hasDynamicOrOpaqueReferenceToAny(spec, affectedFiles, graphView))
        ) {
            retained.push(spec);
        }
    }
    return retained;
}

type AffectedQueryState = {
    changedPaths: string[];
    dependencyFiles: string[] | undefined;
    providerRan: boolean;
    dependenciesCaptured: boolean;
};

function createSelectAffected(
    root: string,
    canonicalRoot: string,
    vitest: VitestInstance,
    unitSpecs: readonly string[],
    configDependencies: readonly string[],
    queryState: AffectedQueryState
): (paths: readonly string[]) => Promise<AffectedUnitGraphSelection> {
    // Read callback-mutated state through functions so control-flow narrowing cannot discard the guards.
    const hasProviderRun = (): boolean => queryState.providerRan;
    const readDependencyFiles = (): string[] | undefined => queryState.dependencyFiles;

    return async (paths: readonly string[]): Promise<AffectedUnitGraphSelection> => {
        if (paths.length === 0 || unitSpecs.length === 0) {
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

        const relatedPaths = new Set(paths);
        if (paths.some(isStylesheetInput)) {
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
        const vitestSelectedSpecs = v1SpecsFrom(root, canonicalRoot, specifications);
        const selectedSpecs = await pruneSelectedSpecs(
            root,
            canonicalRoot,
            vitest,
            configDependencies,
            relatedPaths,
            vitestSelectedSpecs
        );
        return {
            selectedSpecs,
            dependencyIndex: repoRelativePaths(root, canonicalRoot, dependencyFiles),
        };
    };
}

export async function openAffectedUnitGraph(root: string): Promise<AffectedUnitGraph> {
    const { createVitest } = await import('vitest/node');
    const queryState: AffectedQueryState = {
        changedPaths: [],
        dependencyFiles: undefined,
        providerRan: false,
        dependenciesCaptured: false,
    };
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
        const selectAffected = createSelectAffected(
            root,
            canonicalRoot,
            vitest,
            unitSpecs,
            configDependencies,
            queryState
        );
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
