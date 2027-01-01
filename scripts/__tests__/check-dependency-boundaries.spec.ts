import { spawnSync } from 'node:child_process';
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { cruise, type IConfiguration, type IRegularForbiddenRuleType } from 'dependency-cruiser';
import extractDepcruiseConfig from 'dependency-cruiser/config-utl/extract-depcruise-config';
import extractTSConfig from 'dependency-cruiser/config-utl/extract-ts-config';
import {
    createSourceFile,
    parseJsonConfigFileContent,
    readConfigFile,
    resolveModuleName,
    ScriptTarget,
    sys,
} from 'typescript';
import { describe, expect, it, vi } from 'vitest';

import { warningCensusText, type WarningCensusRow, type WarningRow } from '../boundaries/dependency-warning-census.mjs';
import {
    boundariesEnvironment,
    collectCausalEdges,
    compareRows,
    computeModuleTierRows,
    computeWorkerSpawnRows,
    ensureHeapCeiling,
    findContractReexportFindings,
    findMixedTypeValueExports,
    findModelCasingFindings,
    findModuleTierState,
    findStaticGuardFindings,
    findWorkerSpawnState,
    gates,
    gateVerdict,
    isModuleRootIndex,
    isUseCaseBarrel,
    judgeModuleTierRows,
    moduleTiersVerdict,
    refusesBaselineWrite,
    retainWarningViolations,
    runCruise,
    validateWarningCensus,
} from '../check-dependency-boundaries.mjs';

const [mainConfig, reachabilityConfig, testConfig, typeConfig] = await Promise.all([
    extractDepcruiseConfig(resolve(import.meta.dirname, '../../.dependency-cruiser.cjs')),
    extractDepcruiseConfig(resolve(import.meta.dirname, '../boundaries/dependency-cruiser.reachability.cjs')),
    extractDepcruiseConfig(resolve(import.meta.dirname, '../boundaries/dependency-cruiser.tests.cjs')),
    extractDepcruiseConfig(resolve(import.meta.dirname, '../boundaries/dependency-cruiser.types.cjs')),
]);

function forbiddenRules(config: IConfiguration) {
    if (!config.forbidden) {
        throw new Error('Missing forbidden rules');
    }
    return config.forbidden;
}

function requiredRule(config: IConfiguration, name: string): IRegularForbiddenRuleType {
    const found = forbiddenRules(config).find((candidate) => candidate.name === name);
    if (!found || !('from' in found) || !('to' in found)) {
        throw new Error(`Missing dependency rule ${name}`);
    }
    return found;
}

function requiredString(value: string | string[] | undefined): string {
    if (typeof value !== 'string') {
        throw new TypeError('Expected a string path');
    }
    return value;
}

function requiredStrings(value: string | string[] | undefined): string[] {
    if (!Array.isArray(value)) {
        throw new TypeError('Expected a path list');
    }
    return value;
}

function requiredPatterns(value: string | string[] | undefined): string[] {
    if (typeof value === 'string') {
        return [value];
    }
    return requiredStrings(value);
}

const rule = {
    severity: 'error',
    name: 'components-no-usecase-transitively',
};

type FixtureContents = string | readonly string[];
type CommonJsStaticGuardFixture = {
    repositoryDirectory: string;
    repositoryRoot: string;
    useCaseDirectory: string;
};

function writeFixtureFiles(directory: string, fixtures: Record<string, FixtureContents>): void {
    for (const [fileName, contents] of Object.entries(fixtures)) {
        writeFileSync(join(directory, fileName), typeof contents === 'string' ? contents : `${contents.join('\n')}\n`);
    }
}

const warningCensusPath = '.dependency-cruiser-warning-census.json';

function orphanWarning(target: string): WarningRow {
    return {
        type: 'module',
        from: target,
        to: target,
        rule: { severity: 'warn', name: 'no-orphans' },
    };
}

function warningCensusRow(
    target: string,
    classification: WarningCensusRow['classification'],
    evidence: WarningCensusRow['evidence']
): WarningCensusRow {
    return {
        type: 'module',
        from: target,
        to: target,
        rule: { severity: 'warn', name: 'no-orphans' },
        classification,
        evidence,
    };
}

function withWarningCensusFixture(files: Record<string, FixtureContents>, run: (repositoryRoot: string) => void): void {
    const repositoryRoot = mkdtempSync(join(tmpdir(), 'check-dependency-boundaries-warning-census-'));
    try {
        for (const [repoPath, contents] of Object.entries(files)) {
            mkdirSync(dirname(join(repositoryRoot, repoPath)), { recursive: true });
            writeFixtureFiles(repositoryRoot, { [repoPath]: contents });
        }
        run(repositoryRoot);
    } finally {
        rmSync(repositoryRoot, { force: true, recursive: true });
    }
}

function runWarningCensus(
    cruise: Parameters<typeof validateWarningCensus>[0],
    repositoryRoot: string
): { valid: boolean; stdout: string[]; stderr: string[] } {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((message: string) => {
        stdout.push(message);
    });
    const error = vi.spyOn(console, 'error').mockImplementation((message: string) => {
        stderr.push(message);
    });
    try {
        return { valid: validateWarningCensus(cruise, repositoryRoot), stdout, stderr };
    } finally {
        log.mockRestore();
        error.mockRestore();
    }
}

describe('deterministic transformer guard', () => {
    it('rejects direct ambient inputs in production transformers while admitting explicit inputs and creation', () => {
        const { repositoryRoot, repositoryDirectory } = createCommonJsStaticGuardFixture('deterministic-transformers-');
        const transformers = join(repositoryRoot, 'src/modules/Foo/transformers');
        const tests = join(transformers, '__tests__');
        mkdirSync(tests, { recursive: true });
        try {
            writeFixtureFiles(transformers, {
                'bad.ts': [
                    'export const a = Math.random;',
                    "export const b = globalThis['crypto']['randomUUID'];",
                    'export const c = window.crypto.getRandomValues;',
                    "export const d = globalThis.Date['now'];",
                    'export const e = performance.now;',
                    'export const f = new Date();',
                    'export const g = Date(123);',
                    'export const h = self.performance.now();',
                    "export const i = globalThis['Date']();",
                    "export const j = new globalThis['Date']();",
                    'export const k = Math[`random`];',
                ],
                'good.ts': [
                    'export function project(Math: { random: () => number }, Date: { now: () => number }, seed: number) {',
                    '  return [Math.random(), Date.now(), new globalThis.Date(seed)];',
                    '}',
                    'export function local(globalThis: { crypto: { randomUUID: () => string } }) {',
                    '  return globalThis.crypto.randomUUID();',
                    '}',
                ],
            });
            writeFixtureFiles(tests, { 'clock.spec.ts': ['export const value = Math.random();'] });
            writeFixtureFiles(repositoryDirectory, { 'factory.ts': ['export const id = crypto.randomUUID();'] });
            const findings = findStaticGuardFindings(repositoryRoot).filter(({ reason }) =>
                reason.includes('ambient input in transformer')
            );
            expect(findings).toEqual(
                Array.from({ length: 11 }, (_, index) => ({
                    file: 'src/modules/Foo/transformers/bad.ts',
                    line: index + 1,
                    reason: 'ambient input in transformer; pass a recorded value or seed',
                }))
            );
        } finally {
            rmSync(repositoryRoot, { force: true, recursive: true });
        }
    });
});

function vendorFinding(file: string, line: number, moduleSpecifier = '@tauri-apps/api/core') {
    return {
        file,
        line,
        reason: `repository public type surface exposes Tauri vendor type from ${moduleSpecifier}`,
    };
}

function commonJsSurfaceFinding(file: string, line: number) {
    return {
        file,
        line,
        reason: 'CommonJS module, exports, and require are not available under src',
    };
}

function createCommonJsStaticGuardFixture(prefix: string): CommonJsStaticGuardFixture {
    const repositoryRoot = mkdtempSync(join(tmpdir(), prefix));
    const moduleDirectory = join(repositoryRoot, 'src/modules/Foo');
    const repositoryDirectory = join(moduleDirectory, 'repositories');
    const useCaseDirectory = join(moduleDirectory, 'useCases');
    const vendorDirectory = join(repositoryRoot, 'node_modules/@tauri-apps/api');
    mkdirSync(repositoryDirectory, { recursive: true });
    mkdirSync(useCaseDirectory, { recursive: true });
    mkdirSync(vendorDirectory, { recursive: true });

    writeFixtureFiles(repositoryRoot, {
        'package.json': JSON.stringify({ type: 'module' }),
        'src/globals.d.ts': [
            'declare let module: {',
            '    exports: Record<string, unknown>;',
            '    require: (moduleName: string) => any;',
            '};',
            'declare let exports: Record<string, unknown>;',
            'declare let require: (moduleName: string) => any;',
        ],
    });
    writeFixtureFiles(vendorDirectory, {
        'package.json': JSON.stringify({
            name: '@tauri-apps/api',
            type: 'module',
            exports: {
                './core': {
                    types: './core.d.ts',
                    default: './core.js',
                },
            },
        }),
        'core.js': 'export const invoke = null;\n',
        'core.d.ts': 'export type InvokeArgs = { command: string };\n',
    });

    return { repositoryDirectory, repositoryRoot, useCaseDirectory };
}

// Kernel may depend on nothing, core domain only on kernel; Core and Peer share a tier.
const moduleTierManifest = {
    tiers: [
        { name: 'kernel', meaning: 'Knows no domain.', mayDependOn: [] },
        { name: 'core domain', meaning: 'Owns project truth.', mayDependOn: ['kernel'] },
    ],
    modules: {
        Core: { tier: 'core domain', reason: 'Owns a core aggregate.' },
        Kernel: { tier: 'kernel', reason: 'Shared kernel.' },
        Peer: { tier: 'core domain', reason: 'Owns another core aggregate.' },
    },
};

function withModuleTierFixture(files: Record<string, FixtureContents>, run: (repositoryRoot: string) => void): void {
    const repositoryRoot = mkdtempSync(join(tmpdir(), 'check-dependency-boundaries-module-tiers-'));
    try {
        for (const moduleName of Object.keys(moduleTierManifest.modules)) {
            mkdirSync(join(repositoryRoot, 'src/modules', moduleName), { recursive: true });
        }
        for (const [repoPath, contents] of Object.entries(files)) {
            mkdirSync(dirname(join(repositoryRoot, repoPath)), { recursive: true });
            writeFixtureFiles(repositoryRoot, { [repoPath]: contents });
        }
        run(repositoryRoot);
    } finally {
        rmSync(repositoryRoot, { force: true, recursive: true });
    }
}

function moduleTierRowsOf(repositoryRoot: string) {
    return findModuleTierState(repositoryRoot, moduleTierManifest).rows;
}

// Core and Peer form the one allowed cycle; Kernel → Third is the one accepted upward edge.
// Fourth is a core module no allowance names, so a planted edge through it is never accepted.
const allowanceManifest = {
    tiers: moduleTierManifest.tiers,
    modules: {
        Core: { tier: 'core domain', reason: 'Owns a core aggregate.' },
        Fourth: { tier: 'core domain', reason: 'Owns a fourth core aggregate.' },
        Kernel: { tier: 'kernel', reason: 'Shared kernel.' },
        Peer: { tier: 'core domain', reason: 'Owns another core aggregate.' },
        Third: { tier: 'core domain', reason: 'Owns a third core aggregate.' },
    },
    allowedCycles: [
        {
            name: 'pair',
            members: ['Peer', 'Core'],
            reason: 'Core and Peer read each other.',
            retiredBy: 'A redraw.',
        },
    ],
    acceptedTierEdges: [{ from: 'Kernel', to: 'Third', reason: 'Kernel reads a Third type.' }],
};

type SyntheticEdge = { from: string; to: string };

const allowedEdges: SyntheticEdge[] = [
    { from: 'Core', to: 'Peer' },
    { from: 'Peer', to: 'Core' },
    { from: 'Kernel', to: 'Third' },
];

function judgeEdges(edges: SyntheticEdge[], manifest: typeof allowanceManifest = allowanceManifest) {
    const withExamples = edges.map((edge) => ({ ...edge, example: `src/modules/${edge.from}/useCases/x.ts:1` }));
    const { rows } = computeModuleTierRows({ edges: withExamples, manifest });
    return judgeModuleTierRows({ rows, manifest });
}

const allowedPair = { type: 'module-cycle', members: ['Core', 'Peer'] };

function withWorkerSpawnFixture(files: Record<string, FixtureContents>, run: (repositoryRoot: string) => void): void {
    const repositoryRoot = mkdtempSync(join(tmpdir(), 'check-dependency-boundaries-worker-spawns-'));
    try {
        mkdirSync(join(repositoryRoot, 'src'), { recursive: true });
        for (const [repoPath, contents] of Object.entries(files)) {
            mkdirSync(dirname(join(repositoryRoot, repoPath)), { recursive: true });
            writeFixtureFiles(repositoryRoot, { [repoPath]: contents });
        }
        run(repositoryRoot);
    } finally {
        rmSync(repositoryRoot, { force: true, recursive: true });
    }
}

function workerSpawnRowsOf(repositoryRoot: string) {
    return findWorkerSpawnState(repositoryRoot).rows;
}

const nonLiteralWorkerTarget = '<target not a string literal>';

function isUnsupportedSymlinkError(error: unknown): boolean {
    if (typeof error !== 'object' || error === null || !('code' in error)) {
        return false;
    }
    return typeof error.code === 'string' && ['EACCES', 'ENOSYS', 'EOPNOTSUPP', 'EPERM'].includes(error.code);
}

describe('check-dependency-boundaries', () => {
    it.each(['tsconfig.json', 'tsconfig.app.json', 'tests/tsconfig.json'])(
        'resolves the real Basic Pitch loader import with %s compiler options',
        (configName) => {
            const root = resolve(import.meta.dirname, '../..');
            const configPath = join(root, configName);
            const config = readConfigFile(configPath, sys.readFile);
            expect(config.error).toBeUndefined();
            const parsed = parseJsonConfigFileContent(config.config, sys, dirname(configPath), undefined, configPath);
            expect(parsed.errors).toEqual([]);
            const loader = join(root, 'src/modules/AudioAnalysis/repositories/loadBasicPitchModel.ts');
            const result = resolveModuleName('virtual:sourdaw-basic-pitch-model', loader, parsed.options, sys);
            expect(result.resolvedModule?.resolvedFileName).toBe(
                join(root, 'src/modules/AudioAnalysis/repositories/basicPitchModel.d.ts')
            );
            expect(
                resolveModuleName('virtual:sourdaw-basic-pitch-modell', loader, parsed.options, sys).resolvedModule
            ).toBeUndefined();
        }
    );

    it('resolves browser aliases from both suites while keeping the fixture project isolated', () => {
        const root = resolve(import.meta.dirname, '../..');
        const configPath = join(root, 'tests/tsconfig.json');
        const config = readConfigFile(configPath, sys.readFile);
        expect(config.error).toBeUndefined();
        const parsed = parseJsonConfigFileContent(config.config, sys, dirname(configPath), undefined, configPath);
        expect(parsed.errors).toEqual([]);
        for (const suite of ['e2e', 'production-e2e']) {
            const importer = join(root, 'tests', suite, 'browser.spec.ts');
            for (const alias of ['#/utils/base64', '/src/utils/base64']) {
                expect(resolveModuleName(alias, importer, parsed.options, sys).resolvedModule?.resolvedFileName).toBe(
                    join(root, 'src/utils/base64.ts')
                );
            }
            for (const alias of ['#/utils/missing-8197', '/src/utils/missing-8197', '/@vite/client']) {
                expect(resolveModuleName(alias, importer, parsed.options, sys).resolvedModule).toBeUndefined();
            }
        }
        const fixturePath = join(root, 'tests/e2e/fixtures/hmrDisconnect/tsconfig.json');
        const fixtureConfig = readConfigFile(fixturePath, sys.readFile);
        expect(fixtureConfig.error).toBeUndefined();
        const fixture = parseJsonConfigFileContent(
            fixtureConfig.config,
            sys,
            dirname(fixturePath),
            undefined,
            fixturePath
        );
        expect(fixture.errors).toEqual([]);
        const importer = join(dirname(fixturePath), 'fixture.js');
        expect(
            resolveModuleName('/@vite/client', importer, fixture.options, sys).resolvedModule?.resolvedFileName
        ).toBe(join(dirname(fixturePath), 'viteClient.d.ts'));
        expect(resolveModuleName('#/utils/base64', importer, fixture.options, sys).resolvedModule).toBeUndefined();
    });

    it.each([
        ['main', mainConfig, 'src/modules/AudioAnalysis/repositories/loadBasicPitchModel.ts', false],
        ['tests', testConfig, 'src/modules/AudioAnalysis/repositories/__tests__/loadBasicPitchModel.spec.ts', true],
    ])(
        'resolves the Basic Pitch virtual module in the %s graph but rejects a misspelling',
        async (_name, config, realSource, mock) => {
            const root = resolve(import.meta.dirname, '../..');
            const fixture = mkdtempSync(join(tmpdir(), 'basic-pitch-resolver-'));
            try {
                const misspelled = join(fixture, 'misspelled.ts');
                writeFileSync(
                    misspelled,
                    mock
                        ? "vi.mock('virtual:sourdaw-basic-pitch-modell', () => ({}));\n"
                        : "import model from 'virtual:sourdaw-basic-pitch-modell';\nvoid model;\n"
                );
                const result = await cruise([resolve(root, realSource), misspelled], {
                    ...config.options,
                    baseDir: root,
                    outputType: 'json',
                    skipAnalysisNotInRules: false,
                    doNotFollow: { path: '.' },
                    tsConfig: { fileName: resolve(root, 'tsconfig.json') },
                });
                expect(typeof result.output).toBe('string');
                if (typeof result.output !== 'string') {
                    throw new TypeError('Expected dependency-cruiser JSON');
                }
                const graph: unknown = JSON.parse(result.output);
                if (
                    typeof graph !== 'object' ||
                    graph === null ||
                    !('modules' in graph) ||
                    !Array.isArray(graph.modules)
                ) {
                    throw new TypeError('Expected dependency-cruiser modules');
                }
                const dependencies: unknown[] = graph.modules.flatMap((module: unknown) => {
                    if (
                        typeof module !== 'object' ||
                        module === null ||
                        !('dependencies' in module) ||
                        !Array.isArray(module.dependencies)
                    ) {
                        throw new TypeError('Expected dependency-cruiser dependencies');
                    }
                    return Array.from(module.dependencies, (dependency: unknown) => dependency);
                });
                const edge = (id: string) =>
                    dependencies.find(
                        (dependency) =>
                            typeof dependency === 'object' &&
                            dependency !== null &&
                            'module' in dependency &&
                            dependency.module === id
                    );
                expect(edge('virtual:sourdaw-basic-pitch-model')).toMatchObject({
                    resolved: 'src/modules/AudioAnalysis/repositories/basicPitchModel.d.ts',
                    couldNotResolve: false,
                });
                expect(edge('virtual:sourdaw-basic-pitch-modell')).toMatchObject({ couldNotResolve: true });
            } finally {
                rmSync(fixture, { recursive: true, force: true });
            }
        }
    );

    it('should collapse endpoint expansion to the first causal use-case edge', () => {
        const cruise = {
            summary: {
                violations: [
                    {
                        type: 'reachability',
                        from: 'src/modules/Foo/presentations/components/Leaf.tsx',
                        to: 'src/modules/Bar/useCases/a.ts',
                        via: [{ name: 'src/modules/Bar/useCases/index.ts' }],
                        rule,
                    },
                    {
                        type: 'reachability',
                        from: 'src/modules/Foo/presentations/components/Leaf.tsx',
                        to: 'src/modules/Bar/useCases/b.ts',
                        via: [{ name: 'src/modules/Bar/useCases/index.ts' }],
                        rule,
                    },
                ],
            },
            modules: [],
        };

        expect(collectCausalEdges(cruise)).toEqual([
            {
                type: 'reachability-causal',
                from: 'src/modules/Foo/presentations/components/Leaf.tsx',
                to: 'src/modules/Bar/useCases/index.ts',
                rule,
            },
        ]);
    });

    it('should preserve distinct direct use-case crossings', () => {
        const cruise = {
            summary: { violations: [] },
            modules: [
                {
                    source: 'src/components/Leaf.tsx',
                    dependencies: [
                        { resolved: 'src/modules/Bar/useCases/index.ts' },
                        { resolved: 'src/modules/Baz/useCases/index.ts' },
                    ],
                },
            ],
        };

        expect(collectCausalEdges(cruise)).toHaveLength(2);
    });

    it('should report both novel and stale baseline rows', () => {
        const oldRow = { type: 'dependency', from: 'a.ts', to: 'b.ts', rule };
        const newRow = { type: 'dependency', from: 'a.ts', to: 'c.ts', rule };

        expect(compareRows({ current: [newRow], known: [oldRow] })).toEqual({
            novel: [newRow],
            stale: [oldRow],
        });
    });

    it('should detect mixed type and value re-exports', () => {
        const source = "export { run, type RunInput } from './run';\n";

        expect(findMixedTypeValueExports(source, 'useCases/index.ts')).toEqual([
            { file: 'useCases/index.ts', line: 1 },
        ]);
        expect(
            findMixedTypeValueExports("export { run } from './run';\nexport type { RunInput } from './run';\n")
        ).toEqual([]);
    });

    it('should recognize module-root index files across supported extensions and casing', () => {
        const moduleRootEntries = [
            'src/modules/Foo/index.ts',
            'src/modules/Foo/Index.ts',
            'src/modules/Foo/index.tsx',
            'src/modules/Foo/index.js',
            'src/modules/Foo/Index.JSX',
            'src/modules/Foo/index.mjs',
            'src/modules/Foo/index.cjs',
            'src/modules/Foo/index.mts',
            'src/modules/Foo/index.cts',
            'src/modules/Foo/index.d.ts',
            'src/modules/Foo/Index.D.MTS',
            'src\\modules\\Foo\\Index.TSX',
        ];

        for (const filePath of moduleRootEntries) {
            expect(isModuleRootIndex(filePath), filePath).toBe(true);
        }

        const contractEntries = [
            'src/modules/Foo/useCases/index.ts',
            'src/modules/Foo/useCases/Index.tsx',
            'src/modules/Foo/events/index.js',
            'src/modules/Foo/stores/Index.d.ts',
            'src/modules/Foo/presentations/views/index.mts',
            'src/modules/Common/Foo/Index.tsx',
            'src/modules/Supporting/Foo/INDEX.JS',
        ];

        for (const filePath of contractEntries) {
            expect(isModuleRootIndex(filePath), filePath).toBe(false);
        }

        expect(isUseCaseBarrel('src\\modules\\Foo\\useCases\\index.ts')).toBe(true);
    });

    it('should treat a Common folder under src/modules as an ordinary module name', () => {
        const ruleConfig = requiredRule(mainConfig, 'cross-module-index-only');
        const match = new RegExp(requiredString(ruleConfig.from.path)).exec('src/modules/Common/Foo/useCases/run.ts');

        expect(match?.slice(1)).toEqual(['src/modules/', 'Common']);
    });

    // Evaluates the rule the way dependency-cruiser does: `$n` in `to` takes the
    // n-th capture group of the first `from.path` pattern that matches.
    const violatesSameModuleRule = (rule: IRegularForbiddenRuleType, from: string, to: string): boolean => {
        const groups = requiredPatterns(rule.from.path)
            .map((pattern) => new RegExp(pattern).exec(from))
            .find((match) => match !== null);
        if (!groups) {
            throw new Error(`${requiredString(rule.name)} does not match ${from}`);
        }
        const substitute = (pattern: string): string =>
            pattern.replaceAll(/\$(\d)/g, (_, index: string) => groups[Number(index)] ?? '');
        return (
            new RegExp(requiredString(rule.to.path)).test(to) &&
            !requiredPatterns(rule.to.pathNot).some((pattern) => new RegExp(substitute(pattern)).test(to))
        );
    };

    const sameModuleRules: Array<[string, IRegularForbiddenRuleType, string]> = [
        [
            'cross-module-index-only',
            requiredRule(mainConfig, 'cross-module-index-only'),
            'src/modules/Project/useCases/run.ts',
        ],
        [
            'no-relative-cross-module-imports',
            requiredRule(mainConfig, 'no-relative-cross-module-imports'),
            'src/modules/Project/useCases/run.ts',
        ],
        [
            'test cross-module-index-only',
            requiredRule(testConfig, 'cross-module-index-only'),
            'src/modules/Project/useCases/__tests__/run.spec.ts',
        ],
        [
            'test no-relative-cross-module-imports',
            requiredRule(testConfig, 'no-relative-cross-module-imports'),
            'src/modules/Project/useCases/__tests__/run.spec.ts',
        ],
    ];

    it.each(sameModuleRules)('should exempt only the importing module itself from %s', (_name, rule, from) => {
        expect(rule.severity).toBe('error');
        expect(violatesSameModuleRule(rule, from, 'src/modules/Project/models/Thing/Thing.ts')).toBe(false);
        // A module whose name extends the importer's is a different module.
        expect(violatesSameModuleRule(rule, from, 'src/modules/ProjectVersioning/models/Thing/Thing.ts')).toBe(true);
        expect(violatesSameModuleRule(rule, from, 'src/modules/Other/repositories/read.ts')).toBe(true);
    });

    it('should reject a cross-module import of a non-barrel path and accept barrels', () => {
        const rule = requiredRule(mainConfig, 'cross-module-index-only');
        const from = 'src/modules/A/useCases/x.ts';

        expect(violatesSameModuleRule(rule, from, 'src/modules/B/models/Thing/Thing.ts')).toBe(true);
        expect(violatesSameModuleRule(rule, from, 'src/modules/B/repositories/read.ts')).toBe(true);
        expect(violatesSameModuleRule(rule, from, 'src/modules/B/useCases/helper.ts')).toBe(true);
        expect(violatesSameModuleRule(rule, from, 'src/modules/B/useCases/index.ts')).toBe(false);
        expect(violatesSameModuleRule(rule, from, 'src/modules/B/presentations/views/index.ts')).toBe(false);
        expect(violatesSameModuleRule(rule, from, 'src/modules/AB/models/Thing.ts')).toBe(true);
    });

    // Names every path-matching rule that reports one resolved edge, evaluated the
    // way dependency-cruiser does: `$n` in `to.path` and `to.pathNot` takes the n-th
    // capture group of the first `from.path` pattern that matches.
    const rulesReportingEdge = (
        config: IConfiguration,
        edge: { from: string; to: string; dependencyTypes: string[] }
    ): string[] => {
        const pathRules = forbiddenRules(config).filter(
            (rule): rule is IRegularForbiddenRuleType => 'from' in rule && 'to' in rule
        );
        return pathRules
            .filter((rule) => {
                if (rule.to.path === undefined) {
                    return false;
                }
                let groups: string[] | null | undefined = [edge.from];
                if (rule.from.path !== undefined) {
                    groups = [rule.from.path]
                        .flat()
                        .map((pattern) => new RegExp(pattern).exec(edge.from))
                        .find((match) => match !== null);
                }
                if (!groups) {
                    return false;
                }
                const substitute = (pattern: string): RegExp =>
                    new RegExp(pattern.replaceAll(/\$(\d)/g, (_, index: string) => groups[Number(index)] ?? ''));
                const matchesAny = (patterns: string | string[] | undefined, path: string): boolean =>
                    [patterns ?? []].flat().some((pattern) => substitute(pattern).test(path));
                const { dependencyTypes, dependencyTypesNot } = rule.to;
                return (
                    ![rule.from.pathNot ?? []].flat().some((pattern) => new RegExp(pattern).test(edge.from)) &&
                    matchesAny(rule.to.path, edge.to) &&
                    !matchesAny(rule.to.pathNot, edge.to) &&
                    (dependencyTypes === undefined ||
                        dependencyTypes.some((type) => edge.dependencyTypes.includes(type))) &&
                    !(dependencyTypesNot ?? []).some((type) => edge.dependencyTypes.includes(type))
                );
            })
            .map((rule) => requiredString(rule.name));
    };

    it('allows an owning use case to read preferences while blocking a direct view-to-repository edge', () => {
        const rule = 'presentation-no-direct-repositories';
        const repository = 'src/modules/AudioRendering/repositories/loadExportSettings.ts';
        const view = 'src/modules/AudioRendering/presentations/views/ExportDialog.tsx';
        const useCase = 'src/modules/AudioRendering/useCases/loadExportSettings.ts';
        const edge = (from: string, to: string) =>
            rulesReportingEdge(mainConfig, { from, to, dependencyTypes: ['local'] });

        expect(edge(view, repository)).toContain(rule);
        expect(edge(view, useCase)).not.toContain(rule);
        expect(edge(useCase, repository)).not.toContain(rule);
    });

    const ALIASED_VALUE_EDGE = ['local', 'aliased', 'aliased-tsconfig'];
    const ALIASED_TYPE_EDGE = [...ALIASED_VALUE_EDGE, 'type-only'];

    it('keeps private presentation companions behind module and write boundaries', () => {
        const helper = 'src/modules/Yeast/presentations/helpers/previews/createYeastPreviewPresenter.ts';
        const renderer = 'src/modules/Yeast/presentations/renderers/createYeastPreviewCanvasRenderer.ts';
        const ownView = 'src/modules/Yeast/presentations/views/YeastPreviewSurface.tsx';
        const foreignView = 'src/modules/Other/presentations/views/Other.tsx';
        const edge = (from: string, to: string): string[] =>
            rulesReportingEdge(mainConfig, { from, to, dependencyTypes: ALIASED_VALUE_EDGE });

        expect(edge(ownView, helper)).toEqual([]);
        expect(edge(ownView, renderer)).toEqual([]);
        expect(edge(foreignView, helper)).toContain('cross-module-index-only');
        expect(edge(foreignView, renderer)).toContain('cross-module-index-only');
        expect(
            edge('src/modules/Yeast/presentations/helpers/rackActions.ts', 'src/modules/Command/useCases/index.ts')
        ).toEqual([]);
        expect(edge(helper, 'src/modules/Yeast/repositories/read.ts')).toContain('presentation-no-direct-repositories');
        expect(edge('src/modules/Yeast/useCases/run.ts', helper)).toContain('business-no-presentations');
    });

    it.each([
        [
            'an own module-root barrel',
            'src/modules/Foo/useCases/run.ts',
            'src/modules/Foo/index.ts',
            ['no-internal-barrel-import'],
        ],
        [
            'an own contract barrel',
            'src/modules/Foo/useCases/run.ts',
            'src/modules/Foo/stores/index.ts',
            ['no-internal-barrel-import'],
        ],
        [
            'an own nested barrel',
            'src/modules/Foo/useCases/run.ts',
            'src/modules/Foo/useCases/grid/index.ts',
            ['no-internal-barrel-import'],
        ],
        [
            'the root barrel of a module whose name extends the importer',
            'src/modules/Foo/useCases/run.ts',
            'src/modules/FooBar/index.ts',
            ['cross-module-index-only'],
        ],
        [
            'a private module file from the composition root',
            'src/app/bootstrap.ts',
            'src/modules/Transport/handlers/getHandlers.ts',
            ['external-module-contracts-only'],
        ],
        [
            'a contract barrel from the composition root',
            'src/app/bootstrap.ts',
            'src/modules/Transport/useCases/index.ts',
            [],
        ],
    ])('should report a value import of %s under its one boundary rule', (_name, from, to, expected) => {
        expect(rulesReportingEdge(mainConfig, { from, to, dependencyTypes: ALIASED_VALUE_EDGE })).toEqual(expected);
    });

    it('enforces no-internal-barrel-import at error severity in the tests cruise', () => {
        const ruleConfig = requiredRule(testConfig, 'no-internal-barrel-import');
        expect(ruleConfig.severity).toBe('error');
    });

    it.each([
        ['an own module-root barrel', 'src/modules/Foo/index.ts', ['no-internal-barrel-import']],
        ['the own stores contract barrel', 'src/modules/Foo/stores/index.ts', ['no-internal-barrel-import']],
        ['the own useCases contract barrel', 'src/modules/Foo/useCases/index.ts', ['no-internal-barrel-import']],
        ['the own events contract barrel', 'src/modules/Foo/events/index.ts', ['no-internal-barrel-import']],
        ['the own ports contract barrel', 'src/modules/Foo/ports/index.ts', ['no-internal-barrel-import']],
        [
            'the own presentations/views contract barrel',
            'src/modules/Foo/presentations/views/index.ts',
            ['no-internal-barrel-import'],
        ],
        ['an own nested barrel', 'src/modules/Foo/useCases/grid/index.ts', ['no-internal-barrel-import']],
        ['a foreign contract barrel', 'src/modules/Bar/useCases/index.ts', []],
        ['a same-module defining file', 'src/modules/Foo/stores/trackStore.ts', []],
    ])('should handle a module spec import of %s on the tests cruise', (_name, to, expected) => {
        const from = 'src/modules/Foo/useCases/__tests__/run.spec.ts';
        expect(rulesReportingEdge(testConfig, { from, to, dependencyTypes: ALIASED_VALUE_EDGE })).toEqual(expected);
    });

    it('flags own-barrel imports and vi.mock() targets via cruise() on the tests config', async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'no-internal-barrel-tests-')));
        try {
            mkdirSync(join(root, 'src/modules/Foo/stores'), { recursive: true });
            mkdirSync(join(root, 'src/modules/Foo/useCases/__tests__'), { recursive: true });
            mkdirSync(join(root, 'src/modules/Bar/useCases'), { recursive: true });

            writeFixtureFiles(root, {
                'tsconfig.json': JSON.stringify({
                    compilerOptions: {
                        baseUrl: '.',
                        paths: { '#/*': ['src/*'] },
                        module: 'esnext',
                        moduleResolution: 'bundler',
                        target: 'esnext',
                    },
                    include: ['src/**/*'],
                }),
                'src/modules/Foo/stores/trackStore.ts': 'export const trackStore = 1;\n',
                'src/modules/Foo/stores/index.ts': "export { trackStore } from './trackStore';\n",
                'src/modules/Foo/useCases/run.ts': 'export const fooRun = 1;\n',
                'src/modules/Foo/useCases/index.ts': "export { fooRun } from './run';\n",
                'src/modules/Bar/useCases/run.ts': 'export const barRun = 1;\n',
                'src/modules/Bar/useCases/index.ts': "export { barRun } from './run';\n",
                'src/modules/Foo/useCases/__tests__/run.spec.ts': [
                    "import { barRun } from '#/modules/Bar/useCases';",
                    "import { trackStore } from '../../stores/trackStore';",
                    "import { trackStore as badStore } from '#/modules/Foo/stores';",
                    "vi.mock('#/modules/Foo/useCases', () => ({ fooRun: 2 }));",
                    'void barRun;',
                    'void trackStore;',
                    'void badStore;',
                ],
            });

            const tsConfigPath = join(root, 'tsconfig.json');
            const result = await cruise(
                ['src/modules/Foo/useCases/__tests__/run.spec.ts'],
                {
                    ...testConfig.options,
                    baseDir: root,
                    outputType: 'json',
                    ruleSet: { forbidden: testConfig.forbidden },
                    tsConfig: { fileName: tsConfigPath },
                    validate: true,
                },
                undefined,
                { tsConfig: extractTSConfig(tsConfigPath) }
            );

            if (typeof result.output !== 'string') {
                throw new TypeError('Expected dependency-cruiser JSON');
            }
            const parsed: {
                summary: {
                    violations: Array<{ from: string; to: string; rule: { name: string; severity: string } }>;
                };
            } = JSON.parse(result.output);

            const violations = parsed.summary.violations.filter(
                (violation) => violation.rule.name === 'no-internal-barrel-import'
            );
            expect(violations.every((violation) => violation.rule.severity === 'error')).toBe(true);
            expect(violations.some((violation) => violation.to === 'src/modules/Foo/stores/index.ts')).toBe(true);
            expect(violations.some((violation) => violation.to === 'src/modules/Foo/useCases/index.ts')).toBe(true);
            expect(
                parsed.summary.violations.some((violation) => violation.to === 'src/modules/Bar/useCases/index.ts')
            ).toBe(false);
            expect(
                parsed.summary.violations.some((violation) => violation.to === 'src/modules/Foo/stores/trackStore.ts')
            ).toBe(false);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it.each([
        [
            'an own module-root barrel',
            'src/modules/Foo/useCases/run.ts',
            'src/modules/Foo/index.ts',
            ['no-internal-barrel-import-type-only'],
        ],
        [
            'a private module file from the composition root',
            'src/app/bootstrap.ts',
            'src/modules/Transport/handlers/getHandlers.ts',
            ['external-module-contracts-only-type-only'],
        ],
    ])('should report a type-only import of %s on the types cruise', (_name, from, to, expected) => {
        expect(rulesReportingEdge(typeConfig, { from, to, dependencyTypes: ALIASED_TYPE_EDGE })).toEqual(expected);
    });

    it.each([
        [
            'hosted controls',
            'src/modules/AudioEngine/engine/hostedPluginControls.ts',
            'src/modules/PluginHost/useCases/index.ts',
            true,
        ],
        [
            'registry',
            'src/modules/AudioEngine/engine/wasmDeviceRegistry.ts',
            'src/modules/PluginHost/useCases/index.ts',
            true,
        ],
        [
            'foreign contract',
            'src/modules/AudioEngine/engine/TrackNode.ts',
            'src/modules/Arrangement/events/index.ts',
            false,
        ],
        [
            'use-case assembly',
            'src/modules/AudioEngine/useCases/engineDeviceCollaborators.ts',
            'src/modules/PluginHost/useCases/index.ts',
            false,
        ],
    ])('enforces the AudioEngine runtime PluginHost boundary for %s', (_name, from, to, forbidden) => {
        for (const [config, dependencyTypes, ruleName] of [
            [mainConfig, ALIASED_VALUE_EDGE, 'audio-engine-no-plugin-host-usecases'],
            [typeConfig, ALIASED_TYPE_EDGE, 'audio-engine-no-plugin-host-usecases-type-only'],
        ] as const) {
            expect(rulesReportingEdge(config, { from, to, dependencyTypes }).includes(ruleName)).toBe(forbidden);
        }
    });

    it.each([
        ['main', mainConfig],
        ['types', typeConfig],
        ['tests', testConfig],
        ['reachability', reachabilityConfig],
    ])("should pass the %s cruise's rules through dependency-cruiser's own validation", async (_name, config) => {
        await expect(cruise([], { ruleSet: { forbidden: config.forbidden } })).resolves.toBeDefined();
    });

    it('should include tests outside modules and global test setup', () => {
        const ruleConfig = requiredRule(testConfig, 'external-tests-contract-only');
        const matches = (filePath: string): boolean =>
            requiredStrings(ruleConfig.from.path).some((pattern) => new RegExp(pattern).test(filePath));

        expect(matches('src/components/daw/__tests__/RotaryKnob.spec.tsx')).toBe(true);
        expect(matches('src/setupTests.ts')).toBe(true);
        expect(testConfig.options?.exoticRequireStrings).toContain('vi.mock');
        const excluded = mainConfig.options?.exclude;
        if (!excluded || typeof excluded !== 'object' || Array.isArray(excluded)) {
            throw new TypeError('Expected an exclude object');
        }
        expect(excluded.path).toContain('spec');
        expect(testConfig.options?.exclude).toBeUndefined();

        const unresolvedRule = requiredRule(testConfig, 'test-dependencies-must-resolve');
        expect(unresolvedRule.to.couldNotResolve).toBe(true);
    });

    it('should enforce module contract barrels from the real app composition root', () => {
        const appRule = requiredRule(mainConfig, 'external-module-contracts-only');
        const typeAppRule = requiredRule(typeConfig, 'external-module-contracts-only-type-only');

        expect(new RegExp(requiredString(appRule.from.path)).test('src/app/bootstrap.ts')).toBe(true);
        expect(new RegExp(requiredString(typeAppRule.from.path)).test('src/app/registerDependencies.ts')).toBe(true);
        expect(new RegExp(requiredString(appRule.from.path)).test('application/bootstrap.ts')).toBe(false);
        expect(new RegExp(requiredString(appRule.to.path)).test('src/modules/Transport/handlers/getHandlers.ts')).toBe(
            true
        );
        expect(
            requiredPatterns(appRule.to.pathNot).some((pattern) =>
                new RegExp(pattern).test('src/modules/Transport/useCases/index.ts')
            )
        ).toBe(true);
    });

    it('should exclude test-only helpers without hiding production orphans', () => {
        const orphanRule = requiredRule(mainConfig, 'no-orphans');
        const isExcluded = (filePath: string): boolean =>
            requiredStrings(orphanRule.from.pathNot).some((pattern) => new RegExp(pattern).test(filePath));

        expect(
            isExcluded('src/modules/AudioEngine/repositories/offlineScheduler/__tests__/offlineAutomationExemptions.ts')
        ).toBe(true);
        expect(isExcluded('src/modules/Transport/models/DeadModel.ts')).toBe(false);
        expect(isExcluded('src/modules/Transport/events/DeadEvent.ts')).toBe(false);
        expect(isExcluded('src/modules/Transport/types.ts')).toBe(false);
        expect(isExcluded('src/modules/ControlSurface/repositories/pushMidiCodec.ts')).toBe(false);
    });

    it('should keep the warning census rules only in the main cruise and at warn severity', () => {
        const warnRuleNames = (config: IConfiguration): string[] => {
            const dependencyRules = forbiddenRules(config).filter(
                (candidate): candidate is IRegularForbiddenRuleType => 'from' in candidate && 'to' in candidate
            );
            const warnedRules = dependencyRules.filter((candidate) => candidate.severity === 'warn');
            return warnedRules.map((candidate) => candidate.name ?? '').sort();
        };

        expect(warnRuleNames(mainConfig)).toEqual(['no-orphans', 'peer-deps-used']);
        expect(warnRuleNames(reachabilityConfig)).toEqual([]);
        expect(warnRuleNames(testConfig)).toEqual([]);
        expect(warnRuleNames(typeConfig)).toEqual([]);
    });

    it('should isolate worklets from foreign modules and the desktop IPC surface', () => {
        const moduleRule = requiredRule(mainConfig, 'worklets-no-module-runtime-imports');
        const desktopIpcRule = requiredRule(mainConfig, 'worklets-no-app-helper-or-desktop-ipc');

        expect(new RegExp(requiredString(moduleRule.to.path)).test('src/modules/Bar/useCases/run.ts')).toBe(true);
        expect(
            new RegExp(requiredString(moduleRule.to.path)).test(
                'src/modules/AudioEngine/workers/grandBouleEngineWorker.ts'
            )
        ).toBe(true);
        expect(
            new RegExp(requiredString(moduleRule.to.path)).test('src/modules/AudioEngine/worklets/wasmView.ts')
        ).toBe(false);
        expect(
            new RegExp(requiredString(desktopIpcRule.to.path)).test('/node_modules/.pnpm/@tauri-apps/api/index.js')
        ).toBe(true);
        expect(new RegExp(requiredString(desktopIpcRule.from.path)).test('src/modules/A/worklets/processor.ts')).toBe(
            true
        );
        expect(new RegExp(requiredString(desktopIpcRule.to.path)).test('src/helpers/clamp.ts')).toBe(true);
        expect(new RegExp(requiredString(desktopIpcRule.to.path)).test('src/utils/desktopBridge.ts')).toBe(true);
    });

    it('should block reverse imports into AudioEngine worklets while keeping the Yeast Worker client separate', () => {
        const reverseRule = requiredRule(mainConfig, 'module-runtime-no-worklet-imports');

        expect(reverseRule).toBeDefined();
        expect(
            new RegExp(requiredString(reverseRule.from.path)).test('src/modules/Yeast/useCases/addYeastProcessor.ts')
        ).toBe(true);
        expect(new RegExp(requiredString(reverseRule.from.path)).test('src/modules/Yeast/stores/yeastStore.ts')).toBe(
            true
        );
        expect(new RegExp(requiredString(reverseRule.from.path)).test('src/modules/Yeast/repositories/load.ts')).toBe(
            true
        );
        expect(new RegExp(requiredString(reverseRule.from.path)).test('src/modules/Yeast/handlers/run.ts')).toBe(true);
        expect(
            new RegExp(requiredString(reverseRule.from.path)).test(
                'src/modules/Yeast/presentations/views/YeastPanel.tsx'
            )
        ).toBe(true);
        expect(
            new RegExp(requiredString(reverseRule.to.path)).test('src/modules/AudioEngine/worklets/MidiRack.ts')
        ).toBe(true);
        expect(
            new RegExp(requiredString(reverseRule.from.path)).test('src/modules/Yeast/engine/YeastWorkerClient.ts')
        ).toBe(false);

        const testReverseRule = requiredRule(testConfig, 'module-runtime-no-worklet-imports');
        const testFromMatches = (filePath: string): boolean =>
            requiredStrings(testReverseRule.from.path).some((pattern) => new RegExp(pattern).test(filePath));

        expect(testFromMatches('src/modules/Yeast/useCases/__tests__/runtime.spec.ts')).toBe(true);
        expect(testFromMatches('src/modules/Yeast/repositories/__tests__/load.spec.ts')).toBe(true);
        expect(testFromMatches('src/modules/Yeast/stores/__tests__/yeastStore.spec.ts')).toBe(true);
        expect(testFromMatches('src/modules/Yeast/handlers/__tests__/run.spec.ts')).toBe(true);
        expect(testFromMatches('src/modules/Yeast/presentations/views/__tests__/YeastPanel.spec.tsx')).toBe(true);
        expect(
            new RegExp(requiredString(testReverseRule.to.path)).test('src/modules/AudioEngine/worklets/MidiRack.ts')
        ).toBe(true);
    });

    it('should isolate dedicated Workers and block reverse Worker imports', () => {
        const workerRule = requiredRule(mainConfig, 'workers-no-module-runtime-imports');
        const reverseRule = requiredRule(mainConfig, 'module-runtime-no-worker-imports');
        const desktopIpcRule = requiredRule(mainConfig, 'workers-no-app-helper-or-desktop-ipc');
        const testReverseRule = requiredRule(testConfig, 'module-runtime-no-worker-imports');

        expect(workerRule).toBeDefined();
        expect(reverseRule).toBeDefined();
        expect(desktopIpcRule).toBeDefined();
        expect(testReverseRule).toBeDefined();
        expect(new RegExp(requiredString(workerRule.to.path)).test('src/modules/Yeast/useCases/run.ts')).toBe(true);
        expect(new RegExp(requiredString(reverseRule.from.path)).test('src/modules/Yeast/useCases/run.ts')).toBe(true);
        expect(new RegExp(requiredString(reverseRule.to.path)).test('src/modules/Yeast/workers/MidiRack.ts')).toBe(
            true
        );
        expect(
            new RegExp(requiredString(reverseRule.from.path)).test('src/modules/Yeast/engine/YeastWorkerClient.ts')
        ).toBe(false);
        expect(
            new RegExp(requiredString(desktopIpcRule.to.path)).test('/node_modules/.pnpm/@tauri-apps/api/index.js')
        ).toBe(true);
        expect(new RegExp(requiredString(testReverseRule.to.path)).test('src/modules/Yeast/workers/MidiRack.ts')).toBe(
            true
        );
    });

    it('should keep changed zero-debt rules behaviorally exercised', () => {
        const viewRule = requiredRule(mainConfig, 'components-no-view-access');
        const reactRule = requiredRule(mainConfig, 'react-only-in-presentation');
        const reactPathPatterns = requiredPatterns(reactRule.to.path);

        function matchesReactPath(path: string): boolean {
            return reactPathPatterns.some((pattern) => new RegExp(pattern).test(path));
        }

        expect(new RegExp(requiredString(viewRule.from.path)).test('src/components/SharedControl.tsx')).toBe(true);
        expect(
            new RegExp(requiredString(viewRule.from.path)).test('src/modules/Foo/presentations/components/Leaf.tsx')
        ).toBe(true);
        expect(matchesReactPath('/node_modules/react/index.js')).toBe(true);
        expect(matchesReactPath('/node_modules/react/jsx-runtime.js')).toBe(true);
        expect(matchesReactPath('/node_modules/react/jsx-dev-runtime.js')).toBe(true);
        expect(matchesReactPath('/node_modules/react-dom/index.js')).toBe(false);
    });

    it('should enforce desktop IPC origins against resolved packages and bridge laundering', () => {
        const desktopIpcRule = requiredRule(mainConfig, 'desktop-ipc-only-in-repositories');
        const testDesktopIpcRule = requiredRule(testConfig, 'desktop-ipc-only-in-repositories');
        const matches = (patterns: string | string[], filePath: string): boolean => {
            const patternList = Array.isArray(patterns) ? patterns : [patterns];
            return patternList.some((pattern) => new RegExp(pattern).test(filePath));
        };
        const violates = (ruleConfig: IRegularForbiddenRuleType, from: string, to: string): boolean =>
            matches(requiredPatterns(ruleConfig.from.path), from) &&
            !matches(ruleConfig.from.pathNot ?? [], from) &&
            matches(requiredString(ruleConfig.to.path), to);
        const resolvedTauriPaths: [string, ...string[]] = [
            '/node_modules/.pnpm/@tauri-apps+api@2.5.0/node_modules/@tauri-apps/api/index.js',
            '/node_modules/.pnpm/@tauri-apps+plugin-fs@2.5.0/node_modules/@tauri-apps/plugin-fs/dist-js/index.js',
        ];
        const nonModuleOrigins = [
            'src/infra/tauriClient.ts',
            'src/components/TauriClient.tsx',
            'src/app/tauriClient.ts',
            'src/routes/tauriClient.ts',
            'src/engine/tauriClient.ts',
            'src/helpers/tauriClient.ts',
            'src/types/tauriClient.d.ts',
            'src/utils/otherBridge.ts',
            'src/utils/__tests__/other.spec.ts',
        ];
        const allowedRepositoryOrigins: [string, ...string[]] = ['src/modules/Foo/repositories/read.ts'];
        const nestedRepositoryOrigins = [
            'src/modules/Common/Foo/repositories/read.ts',
            'src/modules/Supporting/Foo/repositories/read.ts',
            'src/modules/Foo/useCases/repositories/tauriClient.ts',
            'src/modules/Foo/presentations/repositories/tauriClient.ts',
            'src/modules/Foo/repositoriesSibling/tauriClient.ts',
        ];

        expect(desktopIpcRule.severity).toBe('error');
        expect(testDesktopIpcRule).toBe(desktopIpcRule);
        for (const resolvedTauriPath of resolvedTauriPaths) {
            expect(violates(desktopIpcRule, 'src/modules/Foo/useCases/run.ts', resolvedTauriPath)).toBe(true);
            for (const origin of nonModuleOrigins) {
                expect(violates(desktopIpcRule, origin, resolvedTauriPath)).toBe(true);
            }
            for (const origin of allowedRepositoryOrigins) {
                expect(violates(desktopIpcRule, origin, resolvedTauriPath)).toBe(false);
            }
            for (const origin of nestedRepositoryOrigins) {
                expect(violates(desktopIpcRule, origin, resolvedTauriPath)).toBe(true);
            }
        }
        expect(violates(desktopIpcRule, 'src/modules/Foo/useCases/run.ts', 'src/utils/desktopBridge.ts')).toBe(true);
        expect(violates(desktopIpcRule, 'src/utils/desktopBridge.ts', resolvedTauriPaths[0])).toBe(false);
        expect(violates(desktopIpcRule, 'src/utils/__tests__/desktopBridge.spec.ts', resolvedTauriPaths[0])).toBe(
            false
        );
        expect(violates(desktopIpcRule, allowedRepositoryOrigins[0], 'src/utils/desktopBridge.ts')).toBe(false);
        expect(violates(desktopIpcRule, 'src/utils/otherBridge.ts', 'src/utils/desktopBridge.ts')).toBe(true);
        expect(
            violates(testDesktopIpcRule, 'src/modules/Foo/useCases/__tests__/run.spec.ts', resolvedTauriPaths[0])
        ).toBe(true);
    });

    it('should apply desktop IPC confinement to type-only edges', () => {
        const desktopIpcRule = requiredRule(mainConfig, 'desktop-ipc-only-in-repositories');
        const typeDesktopIpcRule = requiredRule(typeConfig, 'desktop-ipc-only-in-repositories-type-only');
        const matches = (patterns: string | string[] | undefined, filePath: string): boolean => {
            let patternList: string[];
            if (Array.isArray(patterns)) {
                patternList = patterns;
            } else if (patterns) {
                patternList = [patterns];
            } else {
                patternList = [];
            }
            return patternList.some((pattern) => new RegExp(pattern).test(filePath));
        };
        const violates = (from: string, to: string): boolean =>
            matches(typeDesktopIpcRule.from.path, from) &&
            !matches(typeDesktopIpcRule.from.pathNot, from) &&
            matches(typeDesktopIpcRule.to.path, to) &&
            (typeDesktopIpcRule.to.dependencyTypes ?? []).includes('type-only');

        expect(typeDesktopIpcRule).toBeDefined();
        expect(typeDesktopIpcRule.to.dependencyTypes).toEqual(['type-only']);
        expect(typeDesktopIpcRule.from).toEqual(desktopIpcRule.from);
        expect(typeDesktopIpcRule.to.path).toBe(desktopIpcRule.to.path);
        expect(typeDesktopIpcRule.to.pathNot).toEqual(desktopIpcRule.to.pathNot);

        const resolvedTauriPath = '/node_modules/.pnpm/@tauri-apps+api@2.5.0/node_modules/@tauri-apps/api/index.d.ts';
        expect(violates('src/modules/Foo/useCases/run.ts', resolvedTauriPath)).toBe(true);
        expect(violates('src/infra/tauriTypes.ts', resolvedTauriPath)).toBe(true);
        expect(violates('src/modules/Foo/repositories/read.ts', resolvedTauriPath)).toBe(false);
        expect(violates('src/utils/desktopBridge.ts', resolvedTauriPath)).toBe(false);
        expect(violates('src/utils/__tests__/desktopBridge.spec.ts', resolvedTauriPath)).toBe(false);
        expect(violates('src/modules/Foo/useCases/__tests__/run.spec.ts', resolvedTauriPath)).toBe(true);
        expect(violates('src/modules/Foo/useCases/run.ts', 'src/utils/desktopBridge.ts')).toBe(true);
        expect(violates('src/modules/Foo/repositories/read.ts', 'src/utils/desktopBridge.ts')).toBe(false);
    });

    it('should treat only src/modules/<Module>/repositories as a repository surface', () => {
        let repositoryRoot: string | undefined;

        try {
            repositoryRoot = mkdtempSync(join(tmpdir(), 'check-dependency-boundaries-repository-root-'));
            const vendorExport = "export type { InvokeArgs } from '@tauri-apps/api/core';\n";
            const moduleRepository = join(repositoryRoot, 'src/modules/Foo/repositories');
            const namespacedRepository = join(repositoryRoot, 'src/modules/Common/Foo/repositories');
            mkdirSync(moduleRepository, { recursive: true });
            mkdirSync(namespacedRepository, { recursive: true });
            writeFileSync(join(moduleRepository, 'direct.ts'), vendorExport);
            writeFileSync(join(namespacedRepository, 'direct.ts'), vendorExport);
            const consumer = [
                "import type { InvokeArgs } from '../repositories/direct';",
                'export type Consumed = InvokeArgs;',
                '',
            ].join('\n');
            mkdirSync(join(repositoryRoot, 'src/modules/Foo/useCases'), { recursive: true });
            mkdirSync(join(repositoryRoot, 'src/modules/Common/Foo/useCases'), { recursive: true });
            writeFileSync(join(repositoryRoot, 'src/modules/Foo/useCases/consume.ts'), consumer);
            writeFileSync(join(repositoryRoot, 'src/modules/Common/Foo/useCases/consume.ts'), consumer);

            const vendorFiles = findStaticGuardFindings(repositoryRoot)
                .filter(({ reason }) => reason.includes('Tauri vendor type'))
                .map(({ file }) => file);

            expect(vendorFiles).toEqual(['src/modules/Foo/repositories/direct.ts']);
        } finally {
            if (repositoryRoot) {
                rmSync(repositoryRoot, { force: true, recursive: true });
            }
        }
    });

    it('should reject Tauri vendor types crossing repository public surfaces', () => {
        let repositoryRoot: string | undefined;

        try {
            repositoryRoot = mkdtempSync(join(tmpdir(), 'check-dependency-boundaries-tauri-types-'));
            const moduleDirectory = join(repositoryRoot, 'src/modules/Foo');
            const repositoryDirectory = join(moduleDirectory, 'repositories');
            const useCaseDirectory = join(moduleDirectory, 'useCases');
            mkdirSync(repositoryDirectory, { recursive: true });
            mkdirSync(useCaseDirectory, { recursive: true });

            writeFixtureFiles(repositoryDirectory, {
                'direct-export.ts': "export type { InvokeArgs } from '@tauri-apps/api/core';\n",
                'bridge.ts': [
                    "import type { TauriChannel as BridgeChannel } from '#/utils/desktopBridge';",
                    'export type PublicChannel = BridgeChannel<unknown>;',
                    "export { type TauriChannel } from '#/utils/desktopBridge';",
                ],
                'alias.ts': [
                    "import type { InvokeArgs as TauriInvokeArgs } from '@tauri-apps/api/core';",
                    'type LocalInvokeArgs = TauriInvokeArgs;',
                    'export type PublicInvokeArgs = LocalInvokeArgs;',
                    'export interface PublicRequest { args: LocalInvokeArgs; }',
                    'export function send(args: LocalInvokeArgs): LocalInvokeArgs { return args; }',
                    'export function implementationOnly(): void {',
                    '    const args = null as unknown as TauriInvokeArgs;',
                    '    void args;',
                    '}',
                    'function privateOnly(args: TauriInvokeArgs): TauriInvokeArgs { return args; }',
                    'void privateOnly;',
                ],
                'inline.mts': [
                    "export type InlineInvokeArgs = import('@tauri-apps/api/core').InvokeArgs;",
                    "export function inline(args: import('@tauri-apps/api/core').InvokeArgs): void { void args; }",
                ],
                'jsdoc.js': [
                    '/**',
                    " * @param {import('@tauri-apps/api/core').InvokeArgs} args",
                    ' */',
                    'export function jsdocPublic(args) { return args; }',
                ],
                'owner-dto.ts': 'export type OwnerRequest = { args: Record<string, unknown> };\n',
            });

            for (const extension of ['.cjs', '.d.ts', '.js', '.jsx', '.mjs', '.mts', '.ts', '.tsx']) {
                writeFileSync(
                    join(repositoryDirectory, `direct-star${extension}`),
                    "export * from '@tauri-apps/api/core';\n"
                );
            }
            writeFixtureFiles(useCaseDirectory, {
                'consume.ts': [
                    "import type { InvokeArgs } from '../repositories/direct-export';",
                    "import type { InlineInvokeArgs } from '../repositories/inline.mts';",
                    "import { inline } from '../repositories/inline.mts';",
                    "import { jsdocPublic } from '../repositories/jsdoc.js';",
                    "import type { PublicInvokeArgs } from '../repositories/alias';",
                    "import type { PublicRequest } from '../repositories/alias';",
                    "import { send } from '../repositories/alias';",
                    "import type { PublicChannel, TauriChannel } from '../repositories/bridge';",
                    'export function consume(args: InvokeArgs, aliased: PublicInvokeArgs): void {',
                    '    void args;',
                    '    void aliased;',
                    '    void (null as unknown as InlineInvokeArgs);',
                    '    void inline;',
                    '    void jsdocPublic;',
                    '    void (null as unknown as PublicRequest);',
                    '    void send;',
                    '    void (null as unknown as PublicChannel);',
                    '    void (null as unknown as TauriChannel);',
                    '}',
                ],
            });
            const directStarExtensions = ['.cjs', '.d.ts', '.js', '.jsx', '.mjs', '.mts', '.ts', '.tsx'];

            for (const [index, extension] of directStarExtensions.entries()) {
                writeFileSync(
                    join(useCaseDirectory, `consume-direct-star-${index}.ts`),
                    `import * as directStar from '../repositories/direct-star${extension}';\nvoid directStar;\n`
                );
            }

            const findings = findStaticGuardFindings(repositoryRoot);
            const vendorFindings = findings.filter(({ reason }) => reason.includes('Tauri vendor type'));

            expect(vendorFindings).toEqual(
                expect.arrayContaining([
                    vendorFinding('src/modules/Foo/repositories/alias.ts', 3),
                    vendorFinding('src/modules/Foo/repositories/alias.ts', 4),
                    vendorFinding('src/modules/Foo/repositories/alias.ts', 5),
                    vendorFinding('src/modules/Foo/repositories/bridge.ts', 2, '#/utils/desktopBridge'),
                    vendorFinding('src/modules/Foo/repositories/bridge.ts', 3, '#/utils/desktopBridge'),
                    vendorFinding('src/modules/Foo/repositories/direct-export.ts', 1),
                    vendorFinding('src/modules/Foo/repositories/inline.mts', 1),
                    vendorFinding('src/modules/Foo/repositories/inline.mts', 2),
                    vendorFinding('src/modules/Foo/repositories/jsdoc.js', 4),
                ])
            );
            expect(vendorFindings).toHaveLength(17);
            expect(vendorFindings).not.toEqual(
                expect.arrayContaining([vendorFinding('src/modules/Foo/repositories/alias.ts', 6)])
            );
            for (const extension of ['.cjs', '.d.ts', '.js', '.jsx', '.mjs', '.mts', '.ts', '.tsx']) {
                expect(vendorFindings).toContainEqual(
                    vendorFinding(`src/modules/Foo/repositories/direct-star${extension}`, 1)
                );
            }
            expect(vendorFindings.some(({ file }) => file.endsWith('/owner-dto.ts'))).toBe(false);
            expect(findings.some(({ file }) => file.endsWith('/useCases/consume.ts'))).toBe(false);
        } finally {
            if (repositoryRoot) {
                rmSync(repositoryRoot, { force: true, recursive: true });
            }
        }
    });

    it('should reject sibling-imported vendor types wrapped in library generics', () => {
        const { repositoryDirectory, repositoryRoot, useCaseDirectory } = createCommonJsStaticGuardFixture(
            'check-dependency-boundaries-library-generics-'
        );

        try {
            writeFixtureFiles(repositoryDirectory, {
                'vendorTypes.ts': [
                    "import type { InvokeArgs } from '@tauri-apps/api/core';",
                    'export type VendorArgs = InvokeArgs;',
                ],
                'wrapped.ts': [
                    "import type { VendorArgs } from './vendorTypes';",
                    'export type PromiseArgs = Promise<VendorArgs>;',
                    'export type MapArgs = Map<string, VendorArgs>;',
                    'export type CallbackArgs = (args: VendorArgs) => void;',
                    'export type ArrayArgs = ReadonlyArray<VendorArgs>;',
                ],
            });
            writeFixtureFiles(useCaseDirectory, {
                'consume-wrapped.ts': [
                    "import type { ArrayArgs, CallbackArgs, MapArgs, PromiseArgs } from '../repositories/wrapped';",
                    'export type WrappedArgs = ArrayArgs | CallbackArgs | MapArgs | PromiseArgs;',
                ],
            });

            const vendorFindings = findStaticGuardFindings(repositoryRoot).filter(({ reason }) =>
                reason.includes('Tauri vendor type')
            );

            expect(vendorFindings).toEqual([
                vendorFinding('src/modules/Foo/repositories/wrapped.ts', 2),
                vendorFinding('src/modules/Foo/repositories/wrapped.ts', 3),
                vendorFinding('src/modules/Foo/repositories/wrapped.ts', 4),
                vendorFinding('src/modules/Foo/repositories/wrapped.ts', 5),
            ]);
        } finally {
            rmSync(repositoryRoot, { force: true, recursive: true });
        }
    });

    it('should resolve exported vendor types across supported module forms and consumers', () => {
        let repositoryRoot: string | undefined;

        try {
            repositoryRoot = mkdtempSync(join(tmpdir(), 'check-dependency-boundaries-resolved-types-'));
            const moduleDirectory = join(repositoryRoot, 'src/modules/Foo');
            const repositoryDirectory = join(moduleDirectory, 'repositories');
            const useCaseDirectory = join(moduleDirectory, 'useCases');
            const vendorDirectory = join(repositoryRoot, 'node_modules/@tauri-apps/api');
            mkdirSync(repositoryDirectory, { recursive: true });
            mkdirSync(useCaseDirectory, { recursive: true });
            mkdirSync(vendorDirectory, { recursive: true });
            mkdirSync(join(repositoryRoot, 'src/utils'), { recursive: true });

            writeFixtureFiles(repositoryRoot, {
                'package.json': JSON.stringify({ type: 'module' }),
                'src/utils/desktopBridge.ts': 'export type BridgeChannel<T> = { value: T };\n',
            });
            writeFixtureFiles(vendorDirectory, {
                'package.json': JSON.stringify({
                    name: '@tauri-apps/api',
                    type: 'module',
                    exports: {
                        './core': {
                            types: './core.d.ts',
                            default: './core.js',
                        },
                    },
                }),
                'core.js': 'export const invoke = null;\n',
                'core.d.ts': [
                    'export type InvokeArgs = { command: string };',
                    'export type InvokeResult = { data: string };',
                    'export declare function invoke(args: InvokeArgs): Promise<InvokeResult>;',
                    'export declare const channel: <T>(value: T) => T;',
                ],
            });
            writeFixtureFiles(repositoryDirectory, {
                'export-assignment.cts': [
                    "import type { InvokeArgs } from '@tauri-apps/api/core';",
                    '',
                    'const request: InvokeArgs = null as unknown as InvokeArgs;',
                    'export = request;',
                ],
                'jsdoc-name.js': [
                    '/**',
                    " * @param {import('@tauri-apps/api/core').InvokeArgs} args",
                    " * @returns {import('@tauri-apps/api/core').InvokeArgs}",
                    ' */',
                    'export function send(args) {',
                    '    return args;',
                    '}',
                ],
                'inferred.mts': [
                    "import { invoke } from '@tauri-apps/api/core';",
                    '',
                    'const request = { invoke };',
                    'const makeRequest = () => request;',
                    'class RequestBox {',
                    '    value = request;',
                    '    get() {',
                    '        return this.value;',
                    '    }',
                    '}',
                    'const makeGeneric = <T>(value: T) => ({ value, invoke });',
                    'export { request };',
                    'export { makeRequest };',
                    'export { RequestBox };',
                    'export { makeGeneric };',
                ],
                'chain-private.ts': [
                    "import { invoke } from '@tauri-apps/api/core';",
                    'const privateValue = { invoke };',
                    'export { privateValue };',
                ],
                'chain-one.ts': "export { privateValue as aliasValue } from './chain-private';\n",
                'chain-two.ts': "export { aliasValue as publicValue } from './chain-one';\n",
                'repo-only-helper.ts': [
                    "import type { InvokeArgs } from '@tauri-apps/api/core';",
                    'export type InternalRequest = InvokeArgs;',
                ],
                'repo-only-consumer.ts': [
                    "import type { InternalRequest } from './repo-only-helper';",
                    'export type OwnedRequest = { request: InternalRequest };',
                ],
                'external-helper.ts': [
                    "import type { InvokeArgs } from '@tauri-apps/api/core';",
                    'export type ExternalRequest = InvokeArgs;',
                ],
                'internal-implementation.ts': [
                    "import type { InvokeArgs } from '@tauri-apps/api/core';",
                    'export function internalImplementation(): void {',
                    '    const request = null as unknown as InvokeArgs;',
                    '    void request;',
                    '}',
                    'export class InternalImplementation {',
                    '    private request: InvokeArgs = null as unknown as InvokeArgs;',
                    '}',
                ],
            });
            writeFixtureFiles(useCaseDirectory, {
                'consume-resolved-types.cts': [
                    "import exportAssignment = require('../repositories/export-assignment');",
                    "import { send } from '../repositories/jsdoc-name.js';",
                    "import { request, makeRequest, RequestBox, makeGeneric } from '../repositories/inferred.mts';",
                    "import { publicValue } from '../repositories/chain-two';",
                    "import type { ExternalRequest } from '../repositories/external-helper';",
                    "import { internalImplementation, InternalImplementation } from '../repositories/internal-implementation';",
                    'export const consumed = [',
                    '    exportAssignment,',
                    '    send,',
                    '    request,',
                    '    makeRequest,',
                    '    RequestBox,',
                    '    makeGeneric,',
                    '    publicValue,',
                    '    internalImplementation,',
                    '    InternalImplementation,',
                    '];',
                    'export type ConsumedRequest = ExternalRequest;',
                ],
            });

            const findings = findStaticGuardFindings(repositoryRoot).filter(({ reason }) =>
                reason.includes('Tauri vendor type')
            );

            expect(findings).toEqual(
                expect.arrayContaining([
                    vendorFinding('src/modules/Foo/repositories/export-assignment.cts', 4),
                    vendorFinding('src/modules/Foo/repositories/jsdoc-name.js', 5),
                    vendorFinding('src/modules/Foo/repositories/inferred.mts', 12),
                    vendorFinding('src/modules/Foo/repositories/inferred.mts', 13),
                    vendorFinding('src/modules/Foo/repositories/inferred.mts', 14),
                    vendorFinding('src/modules/Foo/repositories/inferred.mts', 15),
                    vendorFinding('src/modules/Foo/repositories/chain-two.ts', 1),
                    vendorFinding('src/modules/Foo/repositories/external-helper.ts', 2),
                ])
            );
            expect(findings).toHaveLength(8);
            expect(findings).not.toEqual(
                expect.arrayContaining([
                    vendorFinding('src/modules/Foo/repositories/repo-only-helper.ts', 2),
                    vendorFinding('src/modules/Foo/repositories/chain-private.ts', 3),
                ])
            );
        } finally {
            if (repositoryRoot) {
                rmSync(repositoryRoot, { force: true, recursive: true });
            }
        }
    });

    it('should keep clean runtime values out of the surface while reporting import types', () => {
        let repositoryRoot: string | undefined;

        try {
            repositoryRoot = mkdtempSync(join(tmpdir(), 'check-dependency-boundaries-adversarial-types-'));
            const moduleDirectory = join(repositoryRoot, 'src/modules/Foo');
            const repositoryDirectory = join(moduleDirectory, 'repositories');
            const useCaseDirectory = join(moduleDirectory, 'useCases');
            const vendorDirectory = join(repositoryRoot, 'node_modules/@tauri-apps/api');
            mkdirSync(repositoryDirectory, { recursive: true });
            mkdirSync(useCaseDirectory, { recursive: true });
            mkdirSync(vendorDirectory, { recursive: true });

            writeFixtureFiles(repositoryRoot, { 'package.json': JSON.stringify({ type: 'module' }) });
            writeFixtureFiles(vendorDirectory, {
                'package.json': JSON.stringify({
                    name: '@tauri-apps/api',
                    type: 'module',
                    exports: {
                        './core': {
                            types: './core.d.ts',
                            default: './core.js',
                        },
                    },
                }),
                'core.js': 'export const invoke = null;\n',
                'core.d.ts': [
                    'export type InvokeArgs = { command: string };',
                    'export declare function invoke<T>(command: string): Promise<T>;',
                ],
            });
            writeFixtureFiles(repositoryDirectory, {
                'runtime-only.ts': [
                    "import { invoke } from '@tauri-apps/api/core';",
                    '',
                    "export const runtimeString: string = invoke<string>('runtime-string') as unknown as string;",
                    "export const runtimePromise: Promise<string> = invoke<string>('runtime-promise');",
                    "export function runtimeFunction(): Promise<string> { return invoke<string>('runtime-function'); }",
                ],
                'factory-runtime.ts': [
                    "import { invoke } from '@tauri-apps/api/core';",
                    'declare function inject<T extends (...args: any[]) => any>(factory: () => T): T & ((...args: any[]) => any);',
                    'export const runtimeFactory = inject(() => async function runtimeFactory(): Promise<string> {',
                    "    return invoke<string>('factory-runtime');",
                    '});',
                ],
                'import-type-source.ts': [
                    "export type Leaked = import('@tauri-apps/api/core').InvokeArgs;",
                    'export type Clean = string;',
                    'export namespace Api {',
                    "    export type Leaked = import('@tauri-apps/api/core').InvokeArgs;",
                    '}',
                ],
            });
            writeFixtureFiles(useCaseDirectory, {
                'consume-adversarial-types.ts': [
                    "import { runtimeString, runtimePromise, runtimeFunction } from '../repositories/runtime-only';",
                    "import { runtimeFactory } from '../repositories/factory-runtime';",
                    '',
                    "export type ExternalMember = import('../repositories/import-type-source').Leaked;",
                    "export type ExternalQualified = import('../repositories/import-type-source').Api.Leaked;",
                    "export type ExternalWhole = typeof import('../repositories/import-type-source');",
                    "export const load = () => import('../repositories/import-type-source');",
                    '',
                    'void runtimeString;',
                    'void runtimePromise;',
                    'void runtimeFunction;',
                    'void runtimeFactory;',
                ],
            });

            const findings = findStaticGuardFindings(repositoryRoot);
            const vendorFindings = findings.filter(({ reason }) => reason.includes('Tauri vendor type'));

            expect(vendorFindings).toEqual([
                vendorFinding('src/modules/Foo/repositories/import-type-source.ts', 1),
                vendorFinding('src/modules/Foo/repositories/import-type-source.ts', 3),
            ]);
            expect(vendorFindings).not.toEqual(
                expect.arrayContaining([
                    vendorFinding('src/modules/Foo/repositories/runtime-only.ts', 3),
                    vendorFinding('src/modules/Foo/repositories/runtime-only.ts', 4),
                    vendorFinding('src/modules/Foo/repositories/runtime-only.ts', 5),
                    vendorFinding('src/modules/Foo/repositories/factory-runtime.ts', 3),
                ])
            );
            expect(findings).toHaveLength(2);
        } finally {
            if (repositoryRoot) {
                rmSync(repositoryRoot, { force: true, recursive: true });
            }
        }
    });

    it('should refuse every CommonJS runtime name under src, whatever is done with it', () => {
        const { repositoryDirectory, repositoryRoot, useCaseDirectory } = createCommonJsStaticGuardFixture(
            'check-dependency-boundaries-commonjs-refusal-'
        );

        try {
            writeFixtureFiles(repositoryDirectory, {
                // Each of these was a separate branch of the interpreter that used to decide whether the
                // mutation reached the public surface. The refusal reports the runtime name itself, so
                // the classification never happens and cannot be wrong.
                'direct.cjs': ['const value = {};', 'module.exports = value;'],
                'named.cjs': ['const value = {};', 'exports.value = value;'],
                'element.cjs': ['const value = {};', "module['exports'] = value;"],
                'aliased.cjs': ['const own = module.exports;', 'own.value = {};'],
                'object-assign.cjs': ['Object.assign(exports, { value: {} });'],
                'iife.cjs': ['(() => {', '    module.exports = { value: {} };', '})();'],
                'inside-branch.cjs': ['if (globalThis.flag) {', '    exports.value = {};', '}'],
                'require-call.cjs': ["const loaded = require('node:path');", 'exports.loaded = loaded;'],
                'require-alias.cjs': ['const load = require;', "const loaded = load('node:path');", 'void loaded;'],
                'shorthand.cjs': ['const carrier = { exports };', 'void carrier;'],
            });
            writeFixtureFiles(useCaseDirectory, {
                'consume-refusal.ts': ['export const consumed = true;'],
            });

            const findings = findStaticGuardFindings(repositoryRoot).filter(({ reason }) =>
                reason.includes('CommonJS')
            );

            // The local-alias and require-alias fixtures are each reported once, at the line that names
            // the runtime object. What the local alias does afterwards no longer has to be classified.
            expect(findings).toEqual([
                commonJsSurfaceFinding('src/modules/Foo/repositories/aliased.cjs', 1),
                commonJsSurfaceFinding('src/modules/Foo/repositories/direct.cjs', 2),
                commonJsSurfaceFinding('src/modules/Foo/repositories/element.cjs', 2),
                commonJsSurfaceFinding('src/modules/Foo/repositories/iife.cjs', 2),
                commonJsSurfaceFinding('src/modules/Foo/repositories/inside-branch.cjs', 2),
                commonJsSurfaceFinding('src/modules/Foo/repositories/named.cjs', 2),
                commonJsSurfaceFinding('src/modules/Foo/repositories/object-assign.cjs', 1),
                commonJsSurfaceFinding('src/modules/Foo/repositories/require-alias.cjs', 1),
                commonJsSurfaceFinding('src/modules/Foo/repositories/require-call.cjs', 1),
                commonJsSurfaceFinding('src/modules/Foo/repositories/require-call.cjs', 2),
                commonJsSurfaceFinding('src/modules/Foo/repositories/shorthand.cjs', 1),
            ]);
        } finally {
            rmSync(repositoryRoot, { force: true, recursive: true });
        }
    });

    it('should refuse CommonJS outside repositories and leave same-named locals alone', () => {
        const { repositoryDirectory, repositoryRoot, useCaseDirectory } = createCommonJsStaticGuardFixture(
            'check-dependency-boundaries-commonjs-scope-'
        );

        try {
            mkdirSync(join(repositoryRoot, 'src/utils'), { recursive: true });
            writeFixtureFiles(repositoryRoot, {
                // No consumer reaches this file, and it is in neither a repository nor a use case. The
                // vendor-type walk would never look at it; the refusal still does.
                'src/utils/legacy.cjs': ['const helper = {};', 'module.exports = helper;'],
            });
            writeFixtureFiles(repositoryDirectory, {
                // A renamed binding names a member of the object or module on the other side, never
                // the ambient runtime — and `module` is ordinary vocabulary in an audio tree. The
                // type deliberately lives in a sibling file: the verdict must not depend on that.
                'lease-model.ts': ['export type Lease = { module: string; exports: string; require: string };'],
                'lease.ts': [
                    "import type { Lease } from './lease-model';",
                    'export function read(lease: Lease) {',
                    '    const { module: wasmModule, exports: surface, require: loader } = lease;',
                    '    return [wasmModule, surface, loader];',
                    '}',
                ],
                'names.ts': ['export const module = 1;'],
                'rename-import.ts': [
                    "import { module as synthModule } from './names';",
                    'export const used = synthModule;',
                ],
                'rename-export.ts': ["export { module as synthModule } from './names';"],
                'locals.ts': [
                    'type Loader = (name: string) => unknown;',
                    'export function load(require: Loader, exports: Record<string, unknown>) {',
                    "    exports.value = require('node:path');",
                    '    return exports;',
                    '}',
                    'export const shape = { module: 1, exports: 2 };',
                    'export const read = shape.module + shape.exports;',
                ],
            });
            writeFixtureFiles(useCaseDirectory, {
                'consume-locals.ts': [
                    "import { load, read, shape } from '../repositories/locals';",
                    'export const consumed = [load, read, shape];',
                ],
            });

            const findings = findStaticGuardFindings(repositoryRoot).filter(({ reason }) =>
                reason.includes('CommonJS')
            );

            expect(findings).toEqual([commonJsSurfaceFinding('src/utils/legacy.cjs', 2)]);
        } finally {
            rmSync(repositoryRoot, { force: true, recursive: true });
        }
    });

    it('should refuse CommonJS reached by declaration, import-equals, or the global object', () => {
        const { repositoryDirectory, repositoryRoot, useCaseDirectory } = createCommonJsStaticGuardFixture(
            'check-dependency-boundaries-commonjs-evasion-'
        );

        try {
            writeFixtureFiles(repositoryDirectory, {
                // A `declare` binds the name to the ambient runtime and emits nothing, so it is the
                // thing being refused rather than a local that shadows it.
                'declared-require.ts': [
                    'declare const require: (name: string) => Record<string, unknown>;',
                    "export const loaded = require('node:path');",
                ],
                'declared-module.ts': [
                    'declare const module: { exports: Record<string, unknown> };',
                    'module.exports = { value: 1 };',
                ],
                // The parser turns this into an external module reference, so there is no `require`
                // identifier anywhere in the tree for the identifier walk to see.
                'import-equals.cts': ["import loader = require('node:path');", 'export = loader;'],
                // Reaching the same runtime through the global object rather than by bare name.
                'global-require.ts': ["export const loaded = globalThis.require('node:path');"],
                'global-module.ts': ['globalThis.module.exports = { value: 1 };'],
            });
            writeFixtureFiles(useCaseDirectory, {
                'consume-evasion.ts': ['export const consumed = true;'],
            });

            const findings = findStaticGuardFindings(repositoryRoot).filter(({ reason }) =>
                reason.includes('CommonJS')
            );

            // Line 1 of each `declare` file names the declaration; the finding lands on the line that
            // reads it. The other three are single-line files.
            expect(findings).toEqual([
                commonJsSurfaceFinding('src/modules/Foo/repositories/declared-module.ts', 2),
                commonJsSurfaceFinding('src/modules/Foo/repositories/declared-require.ts', 2),
                commonJsSurfaceFinding('src/modules/Foo/repositories/global-module.ts', 1),
                commonJsSurfaceFinding('src/modules/Foo/repositories/global-require.ts', 1),
                commonJsSurfaceFinding('src/modules/Foo/repositories/import-equals.cts', 1),
            ]);
        } finally {
            rmSync(repositoryRoot, { force: true, recursive: true });
        }
    });

    it('should refuse a symbolic link that hides source anywhere under src', () => {
        const { repositoryDirectory, repositoryRoot, useCaseDirectory } = createCommonJsStaticGuardFixture(
            'check-dependency-boundaries-symlink-scope-'
        );

        try {
            const outsideDirectory = join(repositoryRoot, 'outside');
            mkdirSync(outsideDirectory, { recursive: true });
            mkdirSync(join(repositoryRoot, 'src/utils'), { recursive: true });
            mkdirSync(join(repositoryRoot, 'src/components'), { recursive: true });
            writeFixtureFiles(outsideDirectory, {
                'legacy.cjs': ['const helper = {};', 'module.exports = helper;'],
                'NOTES.md': '# notes\n',
            });
            // The walk records a link and does not follow it, so neither of the first two targets is
            // ever opened. The documentation link hides nothing and stays clean.
            symlinkSync(join(outsideDirectory, 'legacy.cjs'), join(repositoryRoot, 'src/utils/legacy.cjs'));
            symlinkSync(outsideDirectory, join(repositoryRoot, 'src/utils/vendor'));
            symlinkSync(join(outsideDirectory, 'NOTES.md'), join(repositoryRoot, 'src/components/NOTES.md'));
            writeFixtureFiles(repositoryDirectory, { 'clean.ts': ['export const clean = true;'] });
            writeFixtureFiles(useCaseDirectory, {
                'consume-clean.ts': [
                    "import { clean } from '../repositories/clean';",
                    'export const consumed = clean;',
                ],
            });

            const findings = findStaticGuardFindings(repositoryRoot).filter(({ reason }) =>
                reason.includes('symbolic link')
            );

            expect(findings).toEqual([
                {
                    file: 'src/utils/legacy.cjs',
                    line: 1,
                    reason: 'symbolic link hides source under src from the dependency guard',
                },
                {
                    file: 'src/utils/vendor',
                    line: 1,
                    reason: 'symbolic link hides source under src from the dependency guard',
                },
            ]);
        } finally {
            rmSync(repositoryRoot, { force: true, recursive: true });
        }
    });

    it('should follow signatures of third-party and project types that carry a vendor type', () => {
        let repositoryRoot: string | undefined;

        try {
            repositoryRoot = mkdtempSync(join(tmpdir(), 'check-dependency-boundaries-external-signature-'));
            const moduleDirectory = join(repositoryRoot, 'src/modules/Foo');
            const repositoryDirectory = join(moduleDirectory, 'repositories');
            const useCaseDirectory = join(moduleDirectory, 'useCases');
            const vendorDirectory = join(repositoryRoot, 'node_modules/@tauri-apps/api');
            const thirdPartyDirectory = join(repositoryRoot, 'node_modules/vendorlib');
            mkdirSync(repositoryDirectory, { recursive: true });
            mkdirSync(useCaseDirectory, { recursive: true });
            mkdirSync(vendorDirectory, { recursive: true });
            mkdirSync(thirdPartyDirectory, { recursive: true });

            writeFixtureFiles(repositoryRoot, { 'package.json': JSON.stringify({ type: 'module' }) });
            writeFixtureFiles(vendorDirectory, {
                'package.json': JSON.stringify({
                    name: '@tauri-apps/api',
                    type: 'module',
                    exports: {
                        './core': {
                            types: './core.d.ts',
                            default: './core.js',
                        },
                    },
                }),
                'core.js': 'export const invoke = null;\n',
                'core.d.ts': [
                    'export type InvokeArgs = { command: string };',
                    'export type InvokeResult = { data: string };',
                ],
            });
            // A third-party package can name a type from another package in its own signature, with
            // no type-argument path to it. The syntax pass never reads a file outside the source
            // tree, so the signature walk is the only route to it.
            writeFixtureFiles(thirdPartyDirectory, {
                'package.json': JSON.stringify({
                    name: 'vendorlib',
                    type: 'module',
                    exports: { '.': { types: './index.d.ts', default: './index.js' } },
                }),
                'index.js': 'export const nothing = null;\n',
                'index.d.ts': [
                    "import type { InvokeArgs, InvokeResult } from '@tauri-apps/api/core';",
                    'export interface CallableHandler {',
                    '    (args: InvokeArgs): void;',
                    '}',
                    'export interface ConstructHandler {',
                    '    new (): InvokeResult;',
                    '}',
                ],
            });
            writeFixtureFiles(repositoryDirectory, {
                // Reaches a Tauri type directly, which is what puts this repository's files in the
                // relevance set the vendor walk starts from.
                'seed.ts': [
                    "import type { InvokeResult } from '@tauri-apps/api/core';",
                    'export type Seed = InvokeResult;',
                ],
                'callable-external.ts': [
                    "import type { CallableHandler } from 'vendorlib';",
                    "import type { Seed } from './seed.js';",
                    'export const callableHandler: CallableHandler = () => undefined;',
                    'export type SeededResult = Seed;',
                ],
                'construct-external.ts': [
                    "import type { ConstructHandler } from 'vendorlib';",
                    "import type { Seed } from './seed.js';",
                    'export const ConstructHandlerImpl: ConstructHandler = null as unknown as ConstructHandler;',
                    'export type SeededConstruct = Seed;',
                ],
                // Named like a TypeScript lib file but owned by this repository, so it must still be
                // walked as project code.
                'lib.custom.d.ts': [
                    "import type { InvokeArgs } from '@tauri-apps/api/core';",
                    'export type LibNamedCallable = { (args: InvokeArgs): void };',
                ],
                'callable-lib-named.ts': [
                    "import type { LibNamedCallable } from './lib.custom.js';",
                    'export const libNamedCallable: LibNamedCallable = () => undefined;',
                ],
            });
            writeFixtureFiles(useCaseDirectory, {
                'consume-external-signatures.ts': [
                    "import { callableHandler } from '../repositories/callable-external';",
                    "import { ConstructHandlerImpl } from '../repositories/construct-external';",
                    "import { libNamedCallable } from '../repositories/callable-lib-named';",
                    'export const consumed = [callableHandler, ConstructHandlerImpl, libNamedCallable];',
                ],
            });

            const vendorFindings = findStaticGuardFindings(repositoryRoot).filter(({ reason }) =>
                reason.includes('Tauri vendor type')
            );

            // Each of the three reaches `InvokeArgs`/`InvokeResult` only through a call or construct
            // signature: two through `vendorlib`'s own declaration, one through a repository file
            // whose name matches the TypeScript lib pattern.
            expect(vendorFindings).toEqual([
                vendorFinding('src/modules/Foo/repositories/callable-external.ts', 3),
                vendorFinding('src/modules/Foo/repositories/callable-lib-named.ts', 2),
                vendorFinding('src/modules/Foo/repositories/construct-external.ts', 3),
            ]);
        } finally {
            if (repositoryRoot) {
                rmSync(repositoryRoot, { force: true, recursive: true });
            }
        }
    });

    it('should match vendor bindings by checker symbol, not a same-name local type parameter', () => {
        let repositoryRoot: string | undefined;

        try {
            repositoryRoot = mkdtempSync(join(tmpdir(), 'check-dependency-boundaries-binding-symbol-'));
            const moduleDirectory = join(repositoryRoot, 'src/modules/Foo');
            const repositoryDirectory = join(moduleDirectory, 'repositories');
            const useCaseDirectory = join(moduleDirectory, 'useCases');
            const vendorDirectory = join(repositoryRoot, 'node_modules/@tauri-apps/api');
            mkdirSync(repositoryDirectory, { recursive: true });
            mkdirSync(useCaseDirectory, { recursive: true });
            mkdirSync(vendorDirectory, { recursive: true });

            writeFixtureFiles(repositoryRoot, { 'package.json': JSON.stringify({ type: 'module' }) });
            writeFixtureFiles(vendorDirectory, {
                'package.json': JSON.stringify({
                    name: '@tauri-apps/api',
                    type: 'module',
                    exports: {
                        './core': {
                            types: './core.d.ts',
                            default: './core.js',
                        },
                    },
                }),
                'core.js': 'export const invoke = null;\n',
                'core.d.ts': 'export type InvokeArgs = { command: string };\n',
            });
            writeFixtureFiles(repositoryDirectory, {
                'actual-binding.ts': [
                    "import type { InvokeArgs as ActualArgs } from '@tauri-apps/api/core';",
                    'export type ActualPublic = ActualArgs;',
                ],
                'shadowed-binding.ts': [
                    "import type { InvokeArgs as ImportedArgs } from '@tauri-apps/api/core';",
                    'type ShadowedArgs = ImportedArgs;',
                    'export function clean<ShadowedArgs>(value: ShadowedArgs): ShadowedArgs {',
                    '    return value;',
                    '}',
                ],
            });
            writeFixtureFiles(useCaseDirectory, {
                'consume-binding-symbols.ts': [
                    "import type { ActualPublic } from '../repositories/actual-binding';",
                    "import { clean } from '../repositories/shadowed-binding';",
                    'export type Consumed = ActualPublic;',
                    'void clean;',
                ],
            });

            const vendorFindings = findStaticGuardFindings(repositoryRoot).filter(({ reason }) =>
                reason.includes('Tauri vendor type')
            );

            expect(vendorFindings).toEqual([vendorFinding('src/modules/Foo/repositories/actual-binding.ts', 2)]);
        } finally {
            if (repositoryRoot) {
                rmSync(repositoryRoot, { force: true, recursive: true });
            }
        }
    });

    it('should propagate vendor relevance through an adversarial long repository chain', () => {
        let repositoryRoot: string | undefined;

        try {
            repositoryRoot = mkdtempSync(join(tmpdir(), 'check-dependency-boundaries-relevance-chain-'));
            const moduleDirectory = join(repositoryRoot, 'src/modules/Foo');
            const repositoryDirectory = join(moduleDirectory, 'repositories');
            const useCaseDirectory = join(moduleDirectory, 'useCases');
            const vendorDirectory = join(repositoryRoot, 'node_modules/@tauri-apps/api');
            const chainLength = 700;
            mkdirSync(repositoryDirectory, { recursive: true });
            mkdirSync(useCaseDirectory, { recursive: true });
            mkdirSync(vendorDirectory, { recursive: true });

            const fixtures: Record<string, FixtureContents> = {
                'package.json': JSON.stringify({ type: 'module' }),
                'src/globals.d.ts': 'declare function require(moduleName: string): any;\n',
                'node_modules/@tauri-apps/api/package.json': JSON.stringify({
                    name: '@tauri-apps/api',
                    type: 'module',
                    exports: {
                        './core': {
                            types: './core.d.ts',
                            default: './core.js',
                        },
                    },
                }),
                'node_modules/@tauri-apps/api/core.js': 'export const invoke = null;\n',
                'node_modules/@tauri-apps/api/core.d.ts': [
                    'export type InvokeArgs = { command: string };',
                    'export declare function invoke(command: string): Promise<unknown>;',
                ],
                'src/modules/Foo/repositories/zz-vendor.ts': [
                    "import { invoke } from '@tauri-apps/api/core';",
                    'const privateValue = { invoke };',
                    'export { privateValue };',
                ],
                'src/modules/Foo/useCases/consume-chain.ts': [
                    "import { publicValue } from '../repositories/chain-0000';",
                    'void publicValue;',
                ],
            };
            for (let index = 0; index < chainLength; index += 1) {
                const current = String(index).padStart(4, '0');
                const next = index === chainLength - 1 ? 'zz-vendor' : `chain-${String(index + 1).padStart(4, '0')}`;
                const targetName = index === chainLength - 1 ? 'privateValue' : 'publicValue';
                fixtures[`src/modules/Foo/repositories/chain-${current}.ts`] =
                    `export { ${targetName} as publicValue } from './${next}';\n`;
            }
            writeFixtureFiles(repositoryRoot, fixtures);

            const startedAt = performance.now();
            const vendorFindings = findStaticGuardFindings(repositoryRoot).filter(({ reason }) =>
                reason.includes('Tauri vendor type')
            );
            const elapsedMs = performance.now() - startedAt;

            expect(vendorFindings).toContainEqual(vendorFinding('src/modules/Foo/repositories/chain-0000.ts', 1));
            expect(elapsedMs).toBeLessThan(10_000);
        } finally {
            if (repositoryRoot) {
                rmSync(repositoryRoot, { force: true, recursive: true });
            }
        }
    }, 20_000);

    it('should enforce TitleCase model targets from the configured rule', () => {
        const modelRule = requiredRule(mainConfig, 'models-must-be-title-case');
        const testModelRule = requiredRule(testConfig, 'models-must-be-title-case');
        const matches = (patterns: string | string[] | undefined, filePath: string): boolean => {
            let patternList: string[];
            if (Array.isArray(patterns)) {
                patternList = patterns;
            } else if (patterns) {
                patternList = [patterns];
            } else {
                patternList = [];
            }
            return patternList.some((pattern) => new RegExp(pattern).test(filePath));
        };
        const violates = (filePath: string): boolean =>
            matches(modelRule.to.path, filePath) && !matches(modelRule.to.pathNot, filePath);

        expect(modelRule.severity).toBe('error');
        expect(testModelRule).toBe(modelRule);
        expect(violates('src/modules/Foo/models/foo/FooBar.ts')).toBe(true);
        expect(violates('src/modules/Foo/models/Foo/bar/FooBar.ts')).toBe(true);
        expect(violates('src/modules/Foo/models/Foo/fooBar.ts')).toBe(true);
        expect(violates('src/modules/Foo/models/Foo/Bar/baz.ts')).toBe(true);
        expect(violates('src/modules/Foo/models/Foo/_Bad.ts')).toBe(true);
        expect(violates('src/modules/Foo/models/Foo/Bar/index.ts')).toBe(true);
        expect(violates('src/modules/Foo/models/Foo/__tests__support/Bad.ts')).toBe(true);
        expect(violates('src/modules/Foo/models/Foo/Bar/Baz.ts')).toBe(false);
        expect(violates('src/modules/Command/models/Commands/__tests__/EditCommands.spec.ts')).toBe(false);
        expect(violates('src/modules/Transport/models/index.ts')).toBe(false);
    });

    it('should preflight unreferenced model paths without broad test exclusions', () => {
        const findings = findModelCasingFindings([
            'src/modules/Foo/models/foo/FooBar.ts',
            'src/modules/Foo/models/Foo/bar/Baz.ts',
            'src/modules/Foo/models/Foo/fooBar.ts',
            'src/modules/Foo/models/Foo/_Bad.ts',
            'src/modules/Foo/models/Foo/Bar/badFile.ts',
            'src/modules/Foo/models/Foo/Bar/index.ts',
            'src/modules/Foo/models/Foo/__tests__support/Bad.ts',
            'src/modules/Foo/models/Foo/Bar/Baz.ts',
            'src/modules/Command/models/Commands/__tests__/EditCommands.spec.ts',
            'src/modules/Transport/models/index.ts',
        ]);

        expect(findings.map(({ file }: { file: string }) => file)).toEqual([
            'src/modules/Foo/models/Foo/Bar/badFile.ts',
            'src/modules/Foo/models/Foo/Bar/index.ts',
            'src/modules/Foo/models/Foo/_Bad.ts',
            'src/modules/Foo/models/Foo/__tests__support/Bad.ts',
            'src/modules/Foo/models/Foo/bar/Baz.ts',
            'src/modules/Foo/models/Foo/fooBar.ts',
            'src/modules/Foo/models/foo/FooBar.ts',
        ]);
    });

    it('should refuse unregistered contract-folder re-exports of private surfaces while passing internal imports', () => {
        let repositoryRoot: string | undefined;

        try {
            repositoryRoot = mkdtempSync(join(tmpdir(), 'check-dependency-boundaries-contract-reexport-'));
            const moduleDirectory = join(repositoryRoot, 'src/modules/Foo');
            const modelsDirectory = join(moduleDirectory, 'models');
            const storesDirectory = join(moduleDirectory, 'stores');
            const foreignViewsDirectory = join(repositoryRoot, 'src/modules/Bar/presentations/views');
            mkdirSync(modelsDirectory, { recursive: true });
            mkdirSync(storesDirectory, { recursive: true });
            mkdirSync(foreignViewsDirectory, { recursive: true });

            writeFixtureFiles(modelsDirectory, {
                'ScaleSteps.ts': 'export const SCALE_STEPS = [2, 1, 2];\n',
            });
            writeFixtureFiles(storesDirectory, {
                // The laundering carrier: a non-barrel stores file re-exporting a model value, which
                // the barrel legally re-exports from its own folder — the hop the edge rules cannot
                // see because a re-export edge is indistinguishable from an import edge.
                'scaleCarrier.ts': "export { SCALE_STEPS } from '../models/ScaleSteps';\n",
                'index.ts': "export { SCALE_STEPS } from './scaleCarrier';\n",
                // Consuming the same model for internal use is not a re-export and must stay clean.
                'scaleLegit.ts': [
                    "import { SCALE_STEPS } from '../models/ScaleSteps';",
                    'export const readScaleSteps = (): readonly number[] => SCALE_STEPS;',
                ],
            });
            writeFixtureFiles(foreignViewsDirectory, {
                'ForeignPanel.tsx': [
                    "import { SCALE_STEPS } from '#/modules/Foo/stores';",
                    'export const consumedScaleSteps = SCALE_STEPS;',
                ],
            });

            expect(findContractReexportFindings(repositoryRoot)).toEqual([
                {
                    type: 'contract-reexport',
                    from: 'src/modules/Foo/stores/scaleCarrier.ts',
                    to: 'src/modules/Foo/models/ScaleSteps.ts',
                    rule: {
                        severity: 'error',
                        name: 'no-models-repos-transformers-in-contract-folders',
                    },
                },
            ]);
        } finally {
            if (repositoryRoot) {
                rmSync(repositoryRoot, { force: true, recursive: true });
            }
        }
    });

    it('should refuse contract-folder re-exports of private surfaces bound without a module specifier', () => {
        let repositoryRoot: string | undefined;

        try {
            repositoryRoot = mkdtempSync(join(tmpdir(), 'check-dependency-boundaries-contract-reexport-bound-'));
            const moduleDirectory = join(repositoryRoot, 'src/modules/Foo');
            const modelsDirectory = join(moduleDirectory, 'models');
            const storesDirectory = join(moduleDirectory, 'stores');
            const useCasesDirectory = join(moduleDirectory, 'useCases');
            mkdirSync(modelsDirectory, { recursive: true });
            mkdirSync(storesDirectory, { recursive: true });
            mkdirSync(useCasesDirectory, { recursive: true });

            writeFixtureFiles(modelsDirectory, {
                'ScaleSteps.ts': 'export const SCALE_STEPS = [2, 1, 2];\n',
            });
            writeFixtureFiles(storesDirectory, {
                // Each carrier launders the model value through one no-module-specifier export
                // spelling; the from-spelled control above already reddens, these must too.
                'scaleNamedCarrier.ts': [
                    "import { SCALE_STEPS } from '../models/ScaleSteps';",
                    'export { SCALE_STEPS };',
                ],
                'scaleRenamedCarrier.ts': [
                    "import { SCALE_STEPS } from '../models/ScaleSteps';",
                    'export { SCALE_STEPS as STEPS };',
                ],
                'scaleNamespaceCarrier.ts': [
                    "import * as scaleSteps from '../models/ScaleSteps';",
                    'export { scaleSteps };',
                ],
                'scaleDefaultCarrier.ts': [
                    "import ScaleSteps from '../models/ScaleSteps';",
                    'export default ScaleSteps;',
                ],
                'scaleRequireCarrier.ts': [
                    "import scaleSteps = require('../models/ScaleSteps');",
                    'export { scaleSteps };',
                ],
                // Importing a non-private surface and re-exporting it bound is not a private hop.
                'publicCarrier.ts': [
                    "import { readScaleSteps } from '../useCases/readScaleSteps';",
                    'export { readScaleSteps };',
                ],
                'index.ts': [
                    "export { SCALE_STEPS } from './scaleNamedCarrier';",
                    "export { STEPS } from './scaleRenamedCarrier';",
                    "export { scaleSteps } from './scaleNamespaceCarrier';",
                    "export { readScaleSteps } from './publicCarrier';",
                ],
            });
            writeFixtureFiles(useCasesDirectory, {
                'readScaleSteps.ts': 'export const readScaleSteps = (): readonly number[] => [2, 1, 2];\n',
            });

            const rows = findContractReexportFindings(repositoryRoot);
            expect(rows.map(({ from, to }) => `${from} -> ${to}`)).toEqual([
                'src/modules/Foo/stores/scaleDefaultCarrier.ts -> src/modules/Foo/models/ScaleSteps.ts',
                'src/modules/Foo/stores/scaleNamedCarrier.ts -> src/modules/Foo/models/ScaleSteps.ts',
                'src/modules/Foo/stores/scaleNamespaceCarrier.ts -> src/modules/Foo/models/ScaleSteps.ts',
                'src/modules/Foo/stores/scaleRenamedCarrier.ts -> src/modules/Foo/models/ScaleSteps.ts',
                'src/modules/Foo/stores/scaleRequireCarrier.ts -> src/modules/Foo/models/ScaleSteps.ts',
            ]);
        } finally {
            if (repositoryRoot) {
                rmSync(repositoryRoot, { force: true, recursive: true });
            }
        }
    });

    it('should refuse re-exports of a ports file from any other contract folder', () => {
        let repositoryRoot: string | undefined;

        try {
            repositoryRoot = mkdtempSync(join(tmpdir(), 'check-dependency-boundaries-ports-reexport-'));
            const moduleDirectory = join(repositoryRoot, 'src/modules/Foo');
            const portsDirectory = join(moduleDirectory, 'ports');
            const useCasesDirectory = join(moduleDirectory, 'useCases');
            const handlersDirectory = join(moduleDirectory, 'handlers');
            const testHelpersDirectory = join(moduleDirectory, '__tests__');
            const useCasesTestHelpersDirectory = join(useCasesDirectory, '__tests__');
            const modelsDirectory = join(moduleDirectory, 'models');
            mkdirSync(portsDirectory, { recursive: true });
            mkdirSync(useCasesDirectory, { recursive: true });
            mkdirSync(handlersDirectory, { recursive: true });
            mkdirSync(testHelpersDirectory, { recursive: true });
            mkdirSync(useCasesTestHelpersDirectory, { recursive: true });
            mkdirSync(modelsDirectory, { recursive: true });

            writeFixtureFiles(modelsDirectory, {
                'ScaleSteps.ts': 'export type ScaleSteps = readonly number[];\n',
            });
            writeFixtureFiles(portsDirectory, {
                'scalePort.ts': [
                    'let configuredSteps: readonly number[] = [];',
                    'export function configureScaleSteps(steps: readonly number[]): void {',
                    '    configuredSteps = steps;',
                    '}',
                    'export const readConfiguredScaleSteps = (): readonly number[] => configuredSteps;',
                ],
                // A ports file is a contract folder, so it may not re-export a private model.
                'scaleStepsModel.ts': "export type { ScaleSteps } from '../models/ScaleSteps';\n",
                // The ports barrel re-exports its own folder; that is the composition root's surface.
                'index.ts': "export { configureScaleSteps } from './scalePort';\n",
            });
            writeFixtureFiles(useCasesDirectory, {
                // Each carrier would hand the fill to every importer of the useCases barrel.
                'scaleFillCarrier.ts': "export { configureScaleSteps } from '../ports/scalePort';\n",
                'scaleBoundFillCarrier.ts': [
                    "import { configureScaleSteps } from '../ports/scalePort';",
                    'export { configureScaleSteps as fillScaleSteps };',
                ],
                'scaleAliasedFillCarrier.ts': [
                    "import { configureScaleSteps as refillScaleSteps } from '../ports/scalePort';",
                    'export { refillScaleSteps };',
                ],
                // Reading the port for internal use is not a re-export and must stay clean.
                'readScaleSteps.ts': [
                    "import { readConfiguredScaleSteps } from '../ports/scalePort';",
                    'export const readScaleSteps = (): readonly number[] => readConfiguredScaleSteps();',
                ],
                // A useCases file relaying a private-folder carrier passes the fill on unchanged.
                'scaleRelay.ts': "export { relayedScaleSteps } from '../handlers/scaleFillRelay';\n",
                'index.ts': [
                    "export { configureScaleSteps } from './scaleFillCarrier';",
                    "export { fillScaleSteps } from './scaleBoundFillCarrier';",
                    "export { refillScaleSteps } from './scaleAliasedFillCarrier';",
                    "export { readScaleSteps } from './readScaleSteps';",
                    "export { relayedScaleSteps } from './scaleRelay';",
                ],
            });
            writeFixtureFiles(handlersDirectory, {
                'scaleFillRelay.ts': "export { configureScaleSteps as relayedScaleSteps } from '../ports/scalePort';\n",
            });
            writeFixtureFiles(testHelpersDirectory, {
                // A test helper may hand a spec the fill, as the app composition's ports barrel does.
                'scaleFillHelper.ts': "export { configureScaleSteps } from '../ports/scalePort';\n",
            });
            writeFixtureFiles(useCasesTestHelpersDirectory, {
                // A helper inside a contract folder is scanned, and the test-helper exemption keeps it clean.
                'scaleSpecFillHelper.ts': "export { configureScaleSteps } from '../../ports/scalePort';\n",
            });

            const rows = findContractReexportFindings(repositoryRoot);
            expect(
                rows.map(
                    ({ from, to, rule }: { from: string; to: string; rule: { name: string } }) =>
                        `${rule.name}: ${from} -> ${to}`
                )
            ).toEqual([
                'no-port-reexports-outside-ports: src/modules/Foo/handlers/scaleFillRelay.ts -> src/modules/Foo/ports/scalePort.ts',
                'no-models-repos-transformers-in-contract-folders: src/modules/Foo/ports/scaleStepsModel.ts -> src/modules/Foo/models/ScaleSteps.ts',
                'no-port-reexports-outside-ports: src/modules/Foo/useCases/scaleAliasedFillCarrier.ts -> src/modules/Foo/ports/scalePort.ts',
                'no-port-reexports-outside-ports: src/modules/Foo/useCases/scaleBoundFillCarrier.ts -> src/modules/Foo/ports/scalePort.ts',
                'no-port-reexports-outside-ports: src/modules/Foo/useCases/scaleFillCarrier.ts -> src/modules/Foo/ports/scalePort.ts',
            ]);
        } finally {
            if (repositoryRoot) {
                rmSync(repositoryRoot, { force: true, recursive: true });
            }
        }
    });

    it('should reject symlinked model directories and source files before walking targets', ({ skip }) => {
        let repositoryRoot: string | undefined;
        let targetDirectory: string | undefined;

        try {
            repositoryRoot = mkdtempSync(join(tmpdir(), 'check-dependency-boundaries-repo-'));
            targetDirectory = mkdtempSync(join(tmpdir(), 'check-dependency-boundaries-target-'));

            const moduleDirectory = join(repositoryRoot, 'src/modules/SymlinkRegression');
            const targetModelsDirectory = join(targetDirectory, 'models-target');
            const targetModelsFile = join(targetModelsDirectory, 'foo', 'Hidden.ts');
            const targetSourceFile = join(targetDirectory, 'UseCasesIndex.ts');
            const symlinkedModelsDirectory = join(moduleDirectory, 'models');
            const symlinkedSourceFile = join(moduleDirectory, 'useCases/index.ts');

            mkdirSync(dirname(targetModelsFile), { recursive: true });
            mkdirSync(join(moduleDirectory, 'useCases'), { recursive: true });
            writeFileSync(targetModelsFile, 'export const hidden = true;\n');
            writeFileSync(targetSourceFile, "export { run, type RunInput } from './run';\n");

            try {
                symlinkSync(targetModelsDirectory, symlinkedModelsDirectory, 'dir');
                symlinkSync(targetSourceFile, symlinkedSourceFile, 'file');
            } catch (error: unknown) {
                if (isUnsupportedSymlinkError(error)) {
                    skip();
                    return;
                }
                throw error;
            }

            const findings = findStaticGuardFindings(repositoryRoot);
            const relativeModelsPath = relative(repositoryRoot, symlinkedModelsDirectory).replaceAll('\\', '/');
            const relativeSourcePath = relative(repositoryRoot, symlinkedSourceFile).replaceAll('\\', '/');

            expect(findings).toEqual([
                {
                    file: relativeModelsPath,
                    line: 1,
                    reason: 'symbolic link hides source under src from the dependency guard',
                },
                {
                    file: relativeSourcePath,
                    line: 1,
                    reason: 'symbolic link hides source under src from the dependency guard',
                },
            ]);
            expect(new Set(findings.map(({ file }) => file)).size).toBe(findings.length);
        } finally {
            if (repositoryRoot) {
                rmSync(repositoryRoot, { force: true, recursive: true });
            }
            if (targetDirectory) {
                rmSync(targetDirectory, { force: true, recursive: true });
            }
        }
    });

    it('should apply architecture boundaries to type-only edges', () => {
        const typeRuleNames = new Set(forbiddenRules(typeConfig).map((candidate) => candidate.name));

        expect([...typeRuleNames]).toEqual(
            expect.arrayContaining([
                'external-module-contracts-only-type-only',
                'models-are-pure-type-only',
                'no-relative-cross-module-imports-type-only',
                'module-runtime-no-worklet-imports-type-only',
                'workers-no-module-runtime-imports-type-only',
                'module-runtime-no-worker-imports-type-only',
                'react-only-in-presentation-type-only',
            ])
        );

        const reverseTypeRule = requiredRule(typeConfig, 'module-runtime-no-worklet-imports-type-only');
        expect(new RegExp(requiredString(reverseTypeRule.from.path)).test('src/modules/Yeast/useCases/types.ts')).toBe(
            true
        );
        expect(
            new RegExp(requiredString(reverseTypeRule.to.path)).test('src/modules/AudioEngine/worklets/MidiRack.ts')
        ).toBe(true);

        const reverseWorkerTypeRule = requiredRule(typeConfig, 'module-runtime-no-worker-imports-type-only');
        expect(
            new RegExp(requiredString(reverseWorkerTypeRule.to.path)).test('src/modules/Yeast/workers/MidiRack.ts')
        ).toBe(true);
    });

    it('should fail a planted module edge its tier may not take, naming an example import', () => {
        const allowedEdge = {
            'src/modules/Peer/useCases/readKernel.ts': "import { kernel } from '#/modules/Kernel/stores';\n",
        };
        withModuleTierFixture(allowedEdge, (baselineRoot) => {
            const known = moduleTierRowsOf(baselineRoot);
            expect(known).toEqual([]);

            withModuleTierFixture(
                {
                    ...allowedEdge,
                    'src/modules/Kernel/useCases/readCore.ts': [
                        "import { track } from '#/modules/Core/stores';",
                        'export const read = () => track;',
                    ],
                },
                (repositoryRoot) => {
                    const state = findModuleTierState(repositoryRoot, moduleTierManifest);
                    const planted = { type: 'module-tier', from: 'Kernel', to: 'Core' };

                    expect(compareRows({ current: state.rows, known })).toEqual({ novel: [planted], stale: [] });
                    expect([...state.details.values()]).toEqual([
                        'kernel may not depend on core domain; e.g. src/modules/Kernel/useCases/readCore.ts:1',
                    ]);
                }
            );
        });
    });

    it('should leave a stale module-tier row once its last import is removed', () => {
        withModuleTierFixture(
            { 'src/modules/Kernel/useCases/readCore.ts': "export { track } from '#/modules/Core/stores';\n" },
            (repositoryRoot) => {
                const known = moduleTierRowsOf(repositoryRoot);
                expect(known).toEqual([{ type: 'module-tier', from: 'Kernel', to: 'Core' }]);

                rmSync(join(repositoryRoot, 'src/modules/Kernel/useCases/readCore.ts'));

                expect(compareRows({ current: moduleTierRowsOf(repositoryRoot), known })).toEqual({
                    novel: [],
                    stale: known,
                });
            }
        );
    });

    it('should refuse a module directory without a tier and a tier row without a directory', () => {
        withModuleTierFixture({ 'src/modules/Orphan/useCases/run.ts': 'export const run = 1;\n' }, (repositoryRoot) => {
            rmSync(join(repositoryRoot, 'src/modules/Peer'), { recursive: true });

            expect(findModuleTierState(repositoryRoot, moduleTierManifest).findings).toEqual([
                {
                    file: 'scripts/boundaries/dependency-cruiser.module-tiers.cjs',
                    line: 1,
                    reason: 'module Peer has a tier but no src/modules/Peer directory',
                },
                {
                    file: 'scripts/boundaries/dependency-cruiser.module-tiers.cjs',
                    line: 1,
                    reason: 'module Orphan has no tier',
                },
            ]);
        });
    });

    it('should refuse a module that names a tier the manifest does not define', () => {
        withModuleTierFixture({}, (repositoryRoot) => {
            const manifest = {
                ...moduleTierManifest,
                modules: { ...moduleTierManifest.modules, Peer: { tier: 'platform', reason: 'Misplaced.' } },
            };

            expect(findModuleTierState(repositoryRoot, manifest).findings).toEqual([
                {
                    file: 'scripts/boundaries/dependency-cruiser.module-tiers.cjs',
                    line: 1,
                    reason: 'module Peer names unknown tier "platform"',
                },
            ]);
        });
    });

    it('should refuse a tier that may depend on a tier the manifest does not define', () => {
        withModuleTierFixture({}, (repositoryRoot) => {
            const manifest = {
                ...moduleTierManifest,
                tiers: [
                    ...moduleTierManifest.tiers.slice(0, 1),
                    { name: 'core domain', meaning: 'Owns project truth.', mayDependOn: ['kernel', 'platform'] },
                ],
            };

            expect(findModuleTierState(repositoryRoot, manifest).findings).toEqual([
                {
                    file: 'scripts/boundaries/dependency-cruiser.module-tiers.cjs',
                    line: 1,
                    reason: 'tier "core domain" may depend on unknown tier "platform"',
                },
            ]);
        });
    });

    it('should report a two-module cycle as one strongly connected component row', () => {
        withModuleTierFixture(
            {
                'src/modules/Core/useCases/readPeer.ts': "import type { Peer } from '#/modules/Peer/stores';\n",
                'src/modules/Peer/useCases/loadCore.ts':
                    "export const load = () => import('#/modules/Core/useCases');\n",
            },
            (repositoryRoot) => {
                const rows = moduleTierRowsOf(repositoryRoot);
                expect(rows).toEqual([{ type: 'module-cycle', members: ['Core', 'Peer'] }]);

                // A cycle that grows or shrinks is a different row, never the same one.
                const known = [{ type: 'module-cycle', members: ['Core', 'Kernel', 'Peer'] }];
                expect(compareRows({ current: rows, known })).toEqual({ novel: rows, stale: known });
            }
        );
    });

    it('should ignore edges into presentations and edges from tests, testing helpers and presentations', () => {
        withModuleTierFixture(
            {
                'src/modules/Kernel/useCases/__tests__/readPeer.spec.ts':
                    "import { peer } from '#/modules/Peer/stores';\n",
                'src/modules/Kernel/useCases/readPeer.test.ts': "import { peer } from '#/modules/Peer/stores';\n",
                'src/modules/Kernel/testing/peerFixture.ts': "import { peer } from '#/modules/Peer/stores';\n",
                'src/modules/Kernel/presentations/views/PeerView.tsx':
                    "import { peer } from '#/modules/Peer/stores';\n",
                'src/modules/Kernel/useCases/mountPeer.ts':
                    "import { PeerPanel } from '#/modules/Peer/presentations/views';\n",
                // The one counted edge, spelled relatively, proves the scan itself runs.
                'src/modules/Kernel/useCases/readCore.ts': "import { track } from '../../Core/stores';\n",
            },
            (repositoryRoot) => {
                expect(moduleTierRowsOf(repositoryRoot)).toEqual([{ type: 'module-tier', from: 'Kernel', to: 'Core' }]);
            }
        );
    });

    it('should admit a same-tier edge that the tier list does not name', () => {
        withModuleTierFixture(
            { 'src/modules/Core/useCases/readPeer.ts': "import { peer } from '#/modules/Peer/stores';\n" },
            (repositoryRoot) => {
                expect(moduleTierManifest.tiers[1]?.mayDependOn).not.toContain('core domain');
                expect(moduleTierRowsOf(repositoryRoot)).toEqual([]);
            }
        );
    });

    it('should pass module tier rows that exactly match the manifest allowances', () => {
        const withExamples = allowedEdges.map((edge) => ({ ...edge, example: 'src/modules/x.ts:1' }));
        const { rows } = computeModuleTierRows({ edges: withExamples, manifest: allowanceManifest });

        expect(rows).toEqual([allowedPair, { type: 'module-tier', from: 'Kernel', to: 'Third' }]);
        expect(judgeModuleTierRows({ rows, manifest: allowanceManifest })).toEqual({ novel: [], stale: [] });
    });

    describe('gate verdict the CLI exits on', () => {
        const exactRows = [allowedPair, { type: 'module-tier', from: 'Kernel', to: 'Third' }];
        const novelRow = { type: 'module-tier', from: 'Fourth', to: 'Third' };

        it('should be ok when the rows exactly match the manifest allowances', () => {
            expect(moduleTiersVerdict({ rows: exactRows, manifest: allowanceManifest })).toEqual({
                ok: true,
                novel: [],
                stale: [],
            });
        });

        it('should not be ok when an allowance is stale and no row is novel', () => {
            const verdict = moduleTiersVerdict({ rows: [allowedPair], manifest: allowanceManifest });

            expect(verdict).toEqual({
                ok: false,
                novel: [],
                stale: [{ type: 'module-tier', from: 'Kernel', to: 'Third' }],
            });
        });

        it('should not be ok when a row is novel and no allowance is stale', () => {
            const verdict = moduleTiersVerdict({ rows: [...exactRows, novelRow], manifest: allowanceManifest });

            expect(verdict).toEqual({ ok: false, novel: [novelRow], stale: [] });
        });
    });

    describe('baseline admission', () => {
        it('ignores an allowance-shaped file for zero debt and requires a valid contract ledger', () => {
            const fixture = mkdtempSync(join(tmpdir(), 'boundary-ledger-'));
            try {
                const row = {
                    type: 'worker-spawn',
                    from: 'src/a.ts',
                    to: 'src/b.ts',
                    rule: { severity: 'error', name: 'worker' },
                };
                writeFileSync(
                    join(fixture, '.dependency-cruiser-known-violations-worker-spawns.json'),
                    JSON.stringify([row])
                );
                expect(gateVerdict('workerSpawns', [row], fixture).novel).toEqual([row]);
                expect(() => gateVerdict('contractReexports', [], fixture)).toThrow();
                writeFileSync(join(fixture, '.dependency-cruiser-known-violations-contract-reexports.json'), '{}');
                expect(() => gateVerdict('contractReexports', [], fixture)).toThrow();
                writeFileSync(join(fixture, '.dependency-cruiser-known-violations-contract-reexports.json'), '[]');
                expect(gateVerdict('contractReexports', [], fixture)).toEqual({ current: [], novel: [], stale: [] });
                const ledgerRow = {
                    type: 'contract-reexport',
                    from: 'src/a.ts',
                    to: 'src/old.ts',
                    rule: { severity: 'error', name: 'contract' },
                };
                const changedRow = { ...ledgerRow, to: 'src/new.ts' };
                writeFileSync(
                    join(fixture, '.dependency-cruiser-known-violations-contract-reexports.json'),
                    JSON.stringify([ledgerRow])
                );
                expect(gateVerdict('contractReexports', [ledgerRow], fixture)).toEqual({
                    current: [ledgerRow],
                    novel: [],
                    stale: [],
                });
                expect(gateVerdict('contractReexports', [changedRow], fixture)).toEqual({
                    current: [changedRow],
                    novel: [changedRow],
                    stale: [ledgerRow],
                });
                for (const name of ['main', 'types', 'tests']) {
                    expect(gateVerdict(name, { summary: { violations: [row] } }, fixture).novel).toEqual([row]);
                }
                const reachability = {
                    summary: {
                        violations: [
                            {
                                ...row,
                                from: 'src/components/A.tsx',
                                to: 'src/modules/A/useCases/run.ts',
                                rule: { severity: 'error', name: 'components-no-usecase-transitively' },
                            },
                        ],
                    },
                };
                expect(gateVerdict('reachability', reachability, fixture).novel).toEqual([
                    {
                        type: 'reachability-causal',
                        from: 'src/components/A.tsx',
                        to: 'src/modules/A/useCases/run.ts',
                        rule: { severity: 'error', name: 'components-no-usecase-transitively' },
                    },
                ]);
            } finally {
                rmSync(fixture, { recursive: true, force: true });
            }
        });
    });

    describe('baseline write refusal', () => {
        it.each(['main', 'workerSpawns', 'reachability', 'types', 'tests', 'moduleTiers', 'warnings', 'unknown'])(
            'refuses the wired CLI write before scanning for %s',
            (name) => {
                const result = spawnSync(
                    process.execPath,
                    [resolve(import.meta.dirname, '../check-dependency-boundaries.mjs'), '--write-baseline', name],
                    { encoding: 'utf8' }
                );
                expect(result.status).toBe(1);
                expect(result.stdout).toBe('');
                expect(result.stderr).toContain('Only contractReexports has a writable baseline');
            }
        );

        it('refuses conflicting baseline and warning census flags before scanning', () => {
            const result = spawnSync(
                process.execPath,
                [
                    resolve(import.meta.dirname, '../check-dependency-boundaries.mjs'),
                    '--write-baseline',
                    'contractReexports',
                    '--write-warning-census',
                ],
                { encoding: 'utf8' }
            );
            expect(result.status).toBe(1);
            expect(result.stdout).toBe('');
            expect(result.stderr).toContain('Pass only one of --write-baseline and --write-warning-census.');
        });

        it('should refuse to write a baseline for the manifest-governed moduleTiers gate', () => {
            expect(refusesBaselineWrite('moduleTiers')).toBe(true);
        });

        it('should refuse zero-debt and unknown gates and accept only the contract ledger', () => {
            for (const name of ['main', 'workerSpawns', 'reachability', 'types', 'tests', 'warnings', 'unknown', '']) {
                expect(refusesBaselineWrite(name)).toBe(true);
            }
            expect(refusesBaselineWrite('contractReexports')).toBe(false);
        });
    });

    describe('warning census validation', () => {
        const runtimeFiles: Record<string, FixtureContents> = {
            'src/legacy.ts': 'export const legacy = 1;',
            'src/use.ts': "import { legacy } from './legacy.ts';",
        };
        const runtimeWarning = orphanWarning('src/legacy.ts');
        const runtimeRow = warningCensusRow('src/legacy.ts', 'runtime', [{ file: 'src/use.ts', reference: 'import' }]);
        const runtimeStdout = [
            'warning census: 1 warning row(s) classified from direct references',
            '  warning: src/legacy.ts (no-orphans) — runtime: src/use.ts (import)',
        ];

        it('accepts an exact census over the production source roots and origins', () => {
            const files: Record<string, FixtureContents> = {
                'src/absent.ts': 'export const absent = 1;',
                'src/crate-orphan.ts': 'export const crateOrphan = 1;',
                'src/legacy.ts': 'export const legacy = 1;',
                'src/public-orphan.ts': 'export const publicOrphan = 1;',
                'src/use.ts': "import { legacy } from './legacy.ts';",
                'crates/daw-dsp/tests/fermenter_native_wasm_parity.mjs': "import '/src/crate-orphan.ts';",
                'public/entry.js': "import '/src/public-orphan.ts';",
                '.agents/ui-scripts/tool.ts': "import '/src/public-orphan.ts';",
            };
            const warnings = [
                orphanWarning('src/absent.ts'),
                orphanWarning('src/crate-orphan.ts'),
                orphanWarning('src/legacy.ts'),
                orphanWarning('src/public-orphan.ts'),
            ];
            const expectedRows: WarningCensusRow[] = [
                warningCensusRow('src/absent.ts', 'truly-absent', []),
                warningCensusRow('src/crate-orphan.ts', 'test-only', [
                    { file: 'crates/daw-dsp/tests/fermenter_native_wasm_parity.mjs', reference: 'import' },
                ]),
                warningCensusRow('src/legacy.ts', 'runtime', [{ file: 'src/use.ts', reference: 'import' }]),
                warningCensusRow('src/public-orphan.ts', 'runtime', [
                    { file: '.agents/ui-scripts/tool.ts', reference: 'import' },
                    { file: 'public/entry.js', reference: 'import' },
                ]),
            ];

            withWarningCensusFixture(files, (repositoryRoot) => {
                writeFileSync(join(repositoryRoot, warningCensusPath), warningCensusText(expectedRows));
                const result = runWarningCensus({ summary: { violations: warnings } }, repositoryRoot);

                expect(result).toEqual({
                    valid: true,
                    stdout: [
                        'warning census: 4 warning row(s) classified from direct references',
                        '  warning: src/absent.ts (no-orphans) — truly-absent: no reference found',
                        '  warning: src/crate-orphan.ts (no-orphans) — test-only: crates/daw-dsp/tests/fermenter_native_wasm_parity.mjs (import)',
                        '  warning: src/legacy.ts (no-orphans) — runtime: src/use.ts (import)',
                        '  warning: src/public-orphan.ts (no-orphans) — runtime: .agents/ui-scripts/tool.ts (import), public/entry.js (import)',
                        '✔ warnings: 4 exact census row(s), each classified from direct references',
                    ],
                    stderr: [],
                });
            });
        });

        it('resolves repository-root-absolute references with extensions, index directories and Vite queries', () => {
            const files: Record<string, FixtureContents> = {
                'src/use-absolute.ts': [
                    "import '/src/with-extension.ts';",
                    "import '/src/without-extension';",
                    "import '/src/modules/Foo';",
                    "import '/src/vite-query.ts?url';",
                ],
                'src/with-extension.ts': 'export const withExtension = 1;',
                'src/without-extension.ts': 'export const withoutExtension = 1;',
                'src/modules/Foo/index.ts': 'export const foo = 1;',
                'src/vite-query.ts': 'export const viteQuery = 1;',
            };
            const warnings = [
                orphanWarning('src/with-extension.ts'),
                orphanWarning('src/without-extension.ts'),
                orphanWarning('src/modules/Foo/index.ts'),
                orphanWarning('src/vite-query.ts'),
            ];
            const expectedRows: WarningCensusRow[] = [
                warningCensusRow('src/modules/Foo/index.ts', 'runtime', [
                    { file: 'src/use-absolute.ts', reference: 'import' },
                ]),
                warningCensusRow('src/vite-query.ts', 'runtime', [
                    { file: 'src/use-absolute.ts', reference: 'vite-query' },
                ]),
                warningCensusRow('src/with-extension.ts', 'runtime', [
                    { file: 'src/use-absolute.ts', reference: 'import' },
                ]),
                warningCensusRow('src/without-extension.ts', 'runtime', [
                    { file: 'src/use-absolute.ts', reference: 'import' },
                ]),
            ];

            withWarningCensusFixture(files, (repositoryRoot) => {
                writeFileSync(join(repositoryRoot, warningCensusPath), warningCensusText(expectedRows));
                const result = runWarningCensus({ summary: { violations: warnings } }, repositoryRoot);

                expect(result).toEqual({
                    valid: true,
                    stdout: [
                        'warning census: 4 warning row(s) classified from direct references',
                        '  warning: src/modules/Foo/index.ts (no-orphans) — runtime: src/use-absolute.ts (import)',
                        '  warning: src/vite-query.ts (no-orphans) — runtime: src/use-absolute.ts (vite-query)',
                        '  warning: src/with-extension.ts (no-orphans) — runtime: src/use-absolute.ts (import)',
                        '  warning: src/without-extension.ts (no-orphans) — runtime: src/use-absolute.ts (import)',
                        '✔ warnings: 4 exact census row(s), each classified from direct references',
                    ],
                    stderr: [],
                });
            });
        });

        it('rejects references outside the repository and from non-repository roots', () => {
            const parent = mkdtempSync(join(tmpdir(), 'check-dependency-boundaries-warning-census-'));
            const repositoryRoot = join(parent, 'repository');
            mkdirSync(join(repositoryRoot, 'src'), { recursive: true });
            mkdirSync(join(repositoryRoot, 'node_modules/pkg'), { recursive: true });
            writeFileSync(join(parent, 'outside.ts'), 'export const outside = 1;\n');
            writeFixtureFiles(repositoryRoot, {
                'src/use.ts': ["import '/../outside.ts';", "import '/node_modules/pkg/index.ts';"],
                'src/outside.ts': 'export const outside = 1;\n',
                'node_modules/pkg/index.ts': 'export const pkg = 1;\n',
            });
            const warnings = [orphanWarning('src/outside.ts'), orphanWarning('node_modules/pkg/index.ts')];
            const expectedRows: WarningCensusRow[] = [
                warningCensusRow('node_modules/pkg/index.ts', 'truly-absent', []),
                warningCensusRow('src/outside.ts', 'truly-absent', []),
            ];

            try {
                writeFileSync(join(repositoryRoot, warningCensusPath), warningCensusText(expectedRows));
                const result = runWarningCensus({ summary: { violations: warnings } }, repositoryRoot);

                expect(result).toEqual({
                    valid: true,
                    stdout: [
                        'warning census: 2 warning row(s) classified from direct references',
                        '  warning: node_modules/pkg/index.ts (no-orphans) — truly-absent: no reference found',
                        '  warning: src/outside.ts (no-orphans) — truly-absent: no reference found',
                        '✔ warnings: 2 exact census row(s), each classified from direct references',
                    ],
                    stderr: [],
                });
            } finally {
                rmSync(parent, { force: true, recursive: true });
            }
        });

        it('fails with generation guidance and the complete current census JSON when the census is missing', () => {
            withWarningCensusFixture(runtimeFiles, (repositoryRoot) => {
                const result = runWarningCensus({ summary: { violations: [runtimeWarning] } }, repositoryRoot);

                expect(result).toEqual({
                    valid: false,
                    stdout: runtimeStdout,
                    stderr: [
                        'Missing warning census .dependency-cruiser-warning-census.json. Generate it with: node scripts/check-dependency-boundaries.mjs --write-warning-census',
                        `warning census rows (current):\n${warningCensusText([runtimeRow])}`,
                    ],
                });
            });
        });

        it('fails on a novel warning row and prints the current rows and census JSON', () => {
            withWarningCensusFixture(runtimeFiles, (repositoryRoot) => {
                writeFileSync(join(repositoryRoot, warningCensusPath), warningCensusText([]));
                const result = runWarningCensus({ summary: { violations: [runtimeWarning] } }, repositoryRoot);

                expect(result).toEqual({
                    valid: false,
                    stdout: runtimeStdout,
                    stderr: [
                        '  NEW warning: src/legacy.ts (no-orphans) — runtime',
                        `warning census rows (current):\n${warningCensusText([runtimeRow])}`,
                        'warning census: 1 novel, 0 stale, 0 changed row(s). Update .dependency-cruiser-warning-census.json with node scripts/check-dependency-boundaries.mjs --write-warning-census, or restore the warning.',
                    ],
                });
            });
        });

        it('fails on a stale warning row and prints the current rows and census JSON', () => {
            const staleRow = warningCensusRow('src/stale.ts', 'truly-absent', []);
            withWarningCensusFixture(runtimeFiles, (repositoryRoot) => {
                writeFileSync(join(repositoryRoot, warningCensusPath), warningCensusText([runtimeRow, staleRow]));
                const result = runWarningCensus({ summary: { violations: [runtimeWarning] } }, repositoryRoot);

                expect(result).toEqual({
                    valid: false,
                    stdout: runtimeStdout,
                    stderr: [
                        '  STALE warning: src/stale.ts (no-orphans) — truly-absent',
                        `warning census rows (current):\n${warningCensusText([runtimeRow])}`,
                        'warning census: 0 novel, 1 stale, 0 changed row(s). Update .dependency-cruiser-warning-census.json with node scripts/check-dependency-boundaries.mjs --write-warning-census, or restore the warning.',
                    ],
                });
            });
        });

        it('fails when classification or evidence changed for the same warning', () => {
            const changedRows: WarningCensusRow[] = [
                { ...runtimeRow, classification: 'test-only' },
                { ...runtimeRow, evidence: [{ file: 'src/other.ts', reference: 'import' }] },
            ];
            withWarningCensusFixture(runtimeFiles, (repositoryRoot) => {
                for (const changedRow of changedRows) {
                    writeFileSync(join(repositoryRoot, warningCensusPath), warningCensusText([changedRow]));
                    const result = runWarningCensus({ summary: { violations: [runtimeWarning] } }, repositoryRoot);

                    expect(result).toEqual({
                        valid: false,
                        stdout: runtimeStdout,
                        stderr: [
                            '  CHANGED warning: src/legacy.ts (no-orphans)',
                            `warning census rows (current):\n${warningCensusText([runtimeRow])}`,
                            'warning census: 0 novel, 0 stale, 1 changed row(s). Update .dependency-cruiser-warning-census.json with node scripts/check-dependency-boundaries.mjs --write-warning-census, or restore the warning.',
                        ],
                    });
                }
            });
        });
    });

    it('should fail a planted new member of an allowed cycle', () => {
        const planted = [...allowedEdges, { from: 'Peer', to: 'Fourth' }, { from: 'Fourth', to: 'Core' }];

        expect(judgeEdges(planted)).toEqual({
            novel: [{ type: 'module-cycle', members: ['Core', 'Fourth', 'Peer'] }],
            stale: [allowedPair],
        });
    });

    it('should fail a planted second cycle beside the allowed one', () => {
        const planted = [...allowedEdges, { from: 'Third', to: 'Fourth' }, { from: 'Fourth', to: 'Third' }];

        expect(judgeEdges(planted)).toEqual({
            novel: [{ type: 'module-cycle', members: ['Fourth', 'Third'] }],
            stale: [],
        });
    });

    it('should fail an allowed cycle whose observed cycle has lost a member', () => {
        const manifest = {
            ...allowanceManifest,
            allowedCycles: allowanceManifest.allowedCycles.map((cycle) => ({
                ...cycle,
                members: ['Core', 'Fourth', 'Peer'],
            })),
        };

        expect(judgeEdges(allowedEdges, manifest)).toEqual({
            novel: [allowedPair],
            stale: [{ type: 'module-cycle', members: ['Core', 'Fourth', 'Peer'] }],
        });
    });

    it('should fail a planted upward tier edge no allowance accepts', () => {
        expect(judgeEdges([...allowedEdges, { from: 'Kernel', to: 'Fourth' }])).toEqual({
            novel: [{ type: 'module-tier', from: 'Kernel', to: 'Fourth' }],
            stale: [],
        });
    });

    it('should fail an allowed cycle the code no longer produces as stale', () => {
        const withoutCycle = allowedEdges.filter(({ from, to }) => !(from === 'Peer' && to === 'Core'));

        expect(judgeEdges(withoutCycle)).toEqual({ novel: [], stale: [allowedPair] });
    });

    it('should fail an accepted tier edge the code no longer produces as stale', () => {
        const withoutEdge = allowedEdges.filter(({ from }) => from !== 'Kernel');

        expect(judgeEdges(withoutEdge)).toEqual({
            novel: [],
            stale: [{ type: 'module-tier', from: 'Kernel', to: 'Third' }],
        });
    });

    it('should refuse an allowance whose reason is empty or missing', () => {
        withModuleTierFixture({}, (repositoryRoot) => {
            const reasoned = {
                ...moduleTierManifest,
                allowedCycles: [
                    { name: 'pair', members: ['Core', 'Peer'], reason: 'Both read.', retiredBy: 'A redraw.' },
                ],
                acceptedTierEdges: [{ from: 'Kernel', to: 'Core', reason: 'Kernel reads a Core type.' }],
            };
            expect(findModuleTierState(repositoryRoot, reasoned).findings).toEqual([]);

            const unreasoned = {
                ...reasoned,
                allowedCycles: [{ name: 'pair', members: ['Core', 'Peer'], reason: ' ', retiredBy: '' }],
                acceptedTierEdges: [{ from: 'Kernel', to: 'Core' }],
            };
            expect(findModuleTierState(repositoryRoot, unreasoned).findings).toEqual([
                {
                    file: 'scripts/boundaries/dependency-cruiser.module-tiers.cjs',
                    line: 1,
                    reason: 'allowed cycle "pair" has no reason',
                },
                {
                    file: 'scripts/boundaries/dependency-cruiser.module-tiers.cjs',
                    line: 1,
                    reason: 'allowed cycle "pair" names no decision that would retire it',
                },
                {
                    file: 'scripts/boundaries/dependency-cruiser.module-tiers.cjs',
                    line: 1,
                    reason: 'accepted tier edge Kernel → Core has no reason',
                },
            ]);
        });
    });

    it('checks the transitive infra worker closure while allowing resolvable helpers and packages', () => {
        const entry = 'src/infra/archive/workers/entry.ts';
        const helper = 'src/infra/archive/helper/index.ts';
        const files = {
            'src/infra/archive/start.ts': "new Worker(new URL('./workers/entry.ts', import.meta.url));",
            [entry]: "import '../helper';",
            [helper]: "import '../cycle'; import 'example-package';",
            'src/infra/archive/cycle.ts': "export * from './helper';",
            'node_modules/example-package/package.json':
                '{"name":"example-package","main":"index.js","types":"index.d.ts"}',
            'node_modules/example-package/index.d.ts': 'export {};',
            'node_modules/example-package/index.js': 'export {};',
        };
        withWorkerSpawnFixture(files, (repositoryRoot) => {
            expect(findWorkerSpawnState(repositoryRoot).rows).toEqual([]);
        });
        withWorkerSpawnFixture({ ...files, [helper]: "export * from '#/app/secret';" }, (repositoryRoot) => {
            const state = findWorkerSpawnState(repositoryRoot);
            expect(state.rows).toEqual([{ type: 'infra-worker-dependency', from: helper, to: 'src/app/secret' }]);
            expect([...state.details.values()][0]).toContain(`${entry}:1 → ${helper}:1 → src/app/secret`);
        });
        withWorkerSpawnFixture({ ...files, [helper]: "import('#/modules/Foo/useCases');" }, (repositoryRoot) => {
            expect(workerSpawnRowsOf(repositoryRoot)).toEqual([
                { type: 'infra-worker-dependency', from: helper, to: 'src/modules/Foo/useCases' },
            ]);
        });
    });

    it('rejects a selected worker source that cannot be read as an AST', () => {
        const start = 'src/infra/archive/start.ts';
        const entry = 'src/infra/archive/workers/entry.ts';
        withWorkerSpawnFixture(
            {
                [start]: "new Worker(new URL('./workers/entry.ts', import.meta.url));",
                [entry]: 'export {};',
            },
            (repositoryRoot) => {
                const files = [start, entry].map((repoPath) => ({
                    absolutePath: join(repositoryRoot, repoPath),
                    repoPath,
                }));
                const state = computeWorkerSpawnRows({
                    files,
                    repositoryRoot,
                    sourceFileFor: (path) => {
                        if (path !== join(repositoryRoot, start)) {
                            return undefined;
                        }
                        return createSourceFile(path, readFileSync(path, 'utf8'), ScriptTarget.Latest, true);
                    },
                });
                expect(state.rows).toEqual([
                    { type: 'infra-worker-dependency', from: entry, to: '<source unavailable>' },
                ]);
            }
        );
    });

    it('checks bare specifiers that resolve back into source instead of treating them as packages', () => {
        const entry = 'src/infra/archive/workers/entry.ts';
        withWorkerSpawnFixture(
            {
                'src/infra/archive/start.ts': "new Worker(new URL('./workers/entry.ts', import.meta.url));",
                [entry]: "import 'src/app/secret';",
                'src/app/secret.ts': 'export {};',
            },
            (root) => {
                expect(workerSpawnRowsOf(root)).toEqual([
                    { type: 'infra-worker-dependency', from: entry, to: 'src/app/secret.ts' },
                ]);
            }
        );
    });

    it('rejects bare dependencies that resolve to checkout files outside the source inventory', () => {
        const entry = 'src/infra/archive/workers/entry.ts';
        withWorkerSpawnFixture(
            {
                'src/infra/archive/start.ts': "new Worker(new URL('./workers/entry.ts', import.meta.url));",
                [entry]: "import 'electron/shutdown';",
                'electron/shutdown.ts': 'export {};',
            },
            (root) => {
                expect(workerSpawnRowsOf(root)).toEqual([
                    { type: 'infra-worker-dependency', from: entry, to: 'electron/shutdown.ts' },
                ]);
            }
        );
    });

    it('rejects app helpers and desktop IPC through infra worker helpers', () => {
        const start = 'src/infra/archive/start.ts';
        const entry = 'src/infra/archive/workers/entry.ts';
        const helper = 'src/infra/archive/helper.ts';
        withWorkerSpawnFixture(
            {
                [start]: "new Worker(new URL('./workers/entry.ts', import.meta.url));",
                [entry]: "import '../helper';",
                [helper]: "import '#/helpers/foo'; import '#/utils/desktopBridge'; import '@tauri-apps/api';",
            },
            (root) => {
                expect(workerSpawnRowsOf(root)).toEqual(
                    expect.arrayContaining([
                        { type: 'infra-worker-dependency', from: helper, to: 'src/helpers/foo' },
                        { type: 'infra-worker-dependency', from: helper, to: 'src/utils/desktopBridge' },
                        { type: 'infra-worker-dependency', from: helper, to: '@tauri-apps/api' },
                    ])
                );
                expect(workerSpawnRowsOf(root)).toHaveLength(3);
            }
        );
    });

    it('rejects unresolved infra worker entries, dependencies and nonliteral dynamic imports', () => {
        const start = 'src/infra/archive/start.ts';
        const entry = 'src/infra/archive/workers/entry.ts';
        withWorkerSpawnFixture({ [start]: "new Worker(new URL('./workers/missing.ts', import.meta.url));" }, (root) => {
            expect(workerSpawnRowsOf(root)).toEqual([
                { type: 'worker-spawn', from: start, to: 'src/infra/archive/workers/missing.ts' },
            ]);
        });
        withWorkerSpawnFixture(
            {
                [start]: "new Worker(new URL('./workers/entry.ts', import.meta.url));",
                [entry]: "import './missing'; import 'missing-package'; import(path);",
            },
            (root) => {
                expect(workerSpawnRowsOf(root)).toEqual(
                    expect.arrayContaining([
                        { type: 'infra-worker-dependency', from: entry, to: 'src/infra/archive/workers/missing' },
                        { type: 'infra-worker-dependency', from: entry, to: 'missing-package' },
                        { type: 'infra-worker-dependency', from: entry, to: '<nonliteral import>' },
                    ])
                );
                expect(workerSpawnRowsOf(root)).toHaveLength(3);
            }
        );
    });

    it('should fail a Worker spawned from a file outside a workers/ folder, naming the spawn site', () => {
        withWorkerSpawnFixture({}, (baselineRoot) => {
            const known = workerSpawnRowsOf(baselineRoot);
            expect(known).toEqual([]);

            withWorkerSpawnFixture(
                {
                    'src/modules/Foo/repositories/startFoo.ts': [
                        'export const start = () =>',
                        "    new Worker(new URL('./fooWorker.ts', import.meta.url), { type: 'module' });",
                    ],
                },
                (repositoryRoot) => {
                    const state = findWorkerSpawnState(repositoryRoot);
                    const planted = {
                        type: 'worker-spawn',
                        from: 'src/modules/Foo/repositories/startFoo.ts',
                        to: 'src/modules/Foo/repositories/fooWorker.ts',
                    };

                    expect(compareRows({ current: state.rows, known })).toEqual({ novel: [planted], stale: [] });
                    expect([...state.details.values()]).toEqual([
                        'worker entry must live in a workers/ folder; e.g. line 2',
                    ]);
                }
            );
        });
    });

    it('should admit a Worker, SharedWorker and ?worker import whose target is in a workers/ folder', () => {
        withWorkerSpawnFixture(
            {
                'src/modules/Foo/repositories/startFoo.ts': [
                    "export const a = () => new Worker(new URL('../workers/fooWorker.ts', import.meta.url));",
                    "export const b = () => new SharedWorker(new URL('../workers/fooWorker.ts', import.meta.url));",
                    "export const c = () => import('../workers/fooWorker?worker');",
                ],
                'src/modules/Foo/useCases/startFoo.ts':
                    "import FooWorker from '#/modules/Foo/workers/fooWorker?sharedworker';\nexport { FooWorker };\n",
                'src/infra/archive/extract.ts':
                    "export const e = () => new Worker(new URL('./workers/extractWorker.ts', import.meta.url));\n",
                'src/infra/archive/workers/extractWorker.ts': 'export {};',
            },
            (repositoryRoot) => {
                expect(workerSpawnRowsOf(repositoryRoot)).toEqual([]);
            }
        );
    });

    it('should fail a ?worker import and a new SharedWorker whose target is outside a workers/ folder', () => {
        withWorkerSpawnFixture(
            {
                'src/modules/Foo/repositories/loadFoo.ts': "export const load = () => import('../fooWorker?worker');\n",
                'src/modules/Foo/useCases/shareFoo.ts':
                    "export const share = () => new SharedWorker(new URL('./fooShared.ts', import.meta.url));\n",
                'src/modules/Foo/engine/importFoo.ts':
                    "import FooWorker from './fooEngineWorker?worker';\nexport { FooWorker };\n",
                'src/modules/Foo/engine/nestedWorkersName.ts':
                    "export const n = () => new Worker(new URL('./notworkers/inner.ts', import.meta.url));\n",
            },
            (repositoryRoot) => {
                expect(workerSpawnRowsOf(repositoryRoot).map(({ from, to }) => ({ from, to }))).toEqual([
                    { from: 'src/modules/Foo/engine/importFoo.ts', to: 'src/modules/Foo/engine/fooEngineWorker' },
                    {
                        from: 'src/modules/Foo/engine/nestedWorkersName.ts',
                        to: 'src/modules/Foo/engine/notworkers/inner.ts',
                    },
                    { from: 'src/modules/Foo/repositories/loadFoo.ts', to: 'src/modules/Foo/fooWorker' },
                    { from: 'src/modules/Foo/useCases/shareFoo.ts', to: 'src/modules/Foo/useCases/fooShared.ts' },
                ]);
            }
        );
    });

    it('should fail a combined Vite worker query whose target is outside a workers/ folder', () => {
        withWorkerSpawnFixture(
            {
                'src/modules/Foo/repositories/inline.ts': "import A from '../a?worker&inline';\nexport { A };\n",
                'src/modules/Foo/repositories/shared.ts': "import B from '../b?sharedworker';\nexport { B };\n",
                'src/modules/Foo/repositories/sharedInline.ts':
                    "export const c = () => import('../c?sharedworker&inline');\n",
                'src/modules/Foo/repositories/reversed.ts': "import D from '../d?inline&worker';\nexport { D };\n",
            },
            (repositoryRoot) => {
                expect(workerSpawnRowsOf(repositoryRoot).map(({ from, to }) => ({ from, to }))).toEqual([
                    { from: 'src/modules/Foo/repositories/inline.ts', to: 'src/modules/Foo/a' },
                    { from: 'src/modules/Foo/repositories/reversed.ts', to: 'src/modules/Foo/d' },
                    { from: 'src/modules/Foo/repositories/shared.ts', to: 'src/modules/Foo/b' },
                    { from: 'src/modules/Foo/repositories/sharedInline.ts', to: 'src/modules/Foo/c' },
                ]);
            }
        );
    });

    it('should admit a combined Vite worker query whose target is in a workers/ folder', () => {
        withWorkerSpawnFixture(
            {
                'src/modules/Foo/repositories/inline.ts':
                    "import A from '../workers/a?worker&inline';\nexport { A };\n",
                'src/modules/Foo/repositories/shared.ts': "import B from '../workers/b?sharedworker';\nexport { B };\n",
                'src/modules/Foo/repositories/sharedInline.ts':
                    "export const c = () => import('../workers/c?sharedworker&inline');\n",
            },
            (repositoryRoot) => {
                expect(workerSpawnRowsOf(repositoryRoot)).toEqual([]);
            }
        );
    });

    it('should not count a Vite query that asks for a worker URL, or one that only resembles a worker query', () => {
        withWorkerSpawnFixture(
            {
                'src/modules/Foo/engine/urlForm.ts':
                    "import a from '../worklets/a.ts?worker&url';\nimport b from '../worklets/b.ts?url&worker';\nexport { a, b };\n",
                'src/modules/Foo/engine/lookalike.ts':
                    "import c from '../c?workers';\nimport d from '../d?myworker&inline';\nexport { c, d };\n",
                // The one counted spawn proves the scan itself runs.
                'src/modules/Foo/engine/counted.ts': "import e from '../e?worker&inline';\nexport { e };\n",
            },
            (repositoryRoot) => {
                expect(workerSpawnRowsOf(repositoryRoot).map(({ from }) => from)).toEqual([
                    'src/modules/Foo/engine/counted.ts',
                ]);
            }
        );
    });

    it('should fail import.meta.glob worker queries whose pattern is outside a workers/ folder', () => {
        withWorkerSpawnFixture(
            {
                'src/modules/Foo/repositories/globInline.ts':
                    "export const i = import.meta.glob('./**/*Worker.ts', { query: '?worker&inline' });\n",
                'src/modules/Foo/repositories/globWorker.ts':
                    "export const w = import.meta.glob('./**/*Worker.ts', { query: '?worker' });\n",
                'src/modules/Foo/repositories/unreadable.ts':
                    "export const u = (pattern: string) => import.meta.glob(pattern, { query: '?worker' });\n",
                'src/modules/Foo/useCases/globList.ts':
                    "export const l = import.meta.glob(['../workers/*.ts', '../**/*Worker.ts'], { query: '?worker' });\n",
                'src/modules/Foo/useCases/globObject.ts':
                    "export const o = import.meta.glob('../**/*Worker.ts', { query: { sharedworker: '' } });\n",
                'src/modules/Foo/useCases/globShared.ts':
                    "export const s = import.meta.glob('../**/*Worker.ts', { query: '?sharedworker' });\n",
            },
            (repositoryRoot) => {
                expect(workerSpawnRowsOf(repositoryRoot).map(({ from, to }) => ({ from, to }))).toEqual([
                    {
                        from: 'src/modules/Foo/repositories/globInline.ts',
                        to: 'src/modules/Foo/repositories/**/*Worker.ts',
                    },
                    {
                        from: 'src/modules/Foo/repositories/globWorker.ts',
                        to: 'src/modules/Foo/repositories/**/*Worker.ts',
                    },
                    {
                        from: 'src/modules/Foo/repositories/unreadable.ts',
                        to: nonLiteralWorkerTarget,
                    },
                    {
                        from: 'src/modules/Foo/useCases/globList.ts',
                        to: 'src/modules/Foo/**/*Worker.ts',
                    },
                    {
                        from: 'src/modules/Foo/useCases/globObject.ts',
                        to: 'src/modules/Foo/**/*Worker.ts',
                    },
                    {
                        from: 'src/modules/Foo/useCases/globShared.ts',
                        to: 'src/modules/Foo/**/*Worker.ts',
                    },
                ]);
            }
        );
    });

    it('should admit import.meta.glob worker queries whose pattern is under a workers/ folder', () => {
        withWorkerSpawnFixture(
            {
                'src/modules/Foo/repositories/admitted.ts':
                    "export const a = import.meta.glob('../workers/*.ts', { query: '?worker&inline' });\n" +
                    "export const b = import.meta.glob(['../workers/*.ts', '!../workers/skip.ts'], { query: { sharedworker: '' } });\n" +
                    "export const c = import.meta.glob('/src/modules/Foo/workers/*.ts', { query: '?worker' });\n",
                'src/infra/archive/startGlob.ts':
                    "export const g = import.meta.glob('./workers/*.ts', { query: '?worker' });\n",
                // The one counted spawn proves the scan itself runs.
                'src/modules/Foo/repositories/counted.ts':
                    "export const c = import.meta.glob('./counted/*.ts', { query: '?worker' });\n",
            },
            (repositoryRoot) => {
                expect(workerSpawnRowsOf(repositoryRoot).map(({ from }) => from)).toEqual([
                    'src/modules/Foo/repositories/counted.ts',
                ]);
            }
        );
    });

    it('should not count import.meta.glob queries that ask for a worker URL or only resemble a worker query', () => {
        withWorkerSpawnFixture(
            {
                'src/modules/Foo/repositories/url.ts':
                    "export const u = import.meta.glob('./**/*Worker.ts', { query: '?worker&url' });\n" +
                    "export const v = import.meta.glob('./**/*Worker.ts', { query: '?url&worker' });\n",
                'src/modules/Foo/repositories/lookalike.ts':
                    "export const l = import.meta.glob('./**/*Worker.ts', { query: '?workers' });\n" +
                    "export const m = import.meta.glob('./**/*Worker.ts', { query: '?myworker&inline' });\n" +
                    "export const n = import.meta.glob('./**/*Worker.ts', { query: '?worker=true' });\n" +
                    "export const o = import.meta.glob('./**/*Worker.ts', { query: { worker: true } });\n" +
                    "export const p = import.meta.glob('./**/*Worker.ts', { eager: true });\n",
                // The one counted spawn proves the scan itself runs.
                'src/modules/Foo/repositories/counted.ts':
                    "export const c = import.meta.glob('./**/*Worker.ts', { query: '?worker' });\n",
            },
            (repositoryRoot) => {
                expect(workerSpawnRowsOf(repositoryRoot)).toEqual([
                    {
                        type: 'worker-spawn',
                        from: 'src/modules/Foo/repositories/counted.ts',
                        to: 'src/modules/Foo/repositories/**/*Worker.ts',
                    },
                ]);
            }
        );
    });

    it('should read import.meta.glob worker queries through parenthesized and TypeScript-asserted expressions', () => {
        withWorkerSpawnFixture(
            {
                'src/modules/Foo/repositories/aAsConst.ts':
                    "export const a = import.meta.glob('./**/*Worker.ts', { query: '?worker' } as const);\n",
                'src/modules/Foo/repositories/bAssertedQuery.ts':
                    "export const q = import.meta.glob('./**/*Worker.ts', { query: ('?worker' as const) });\n" +
                    "export const r = import.meta.glob('./**/*Worker.ts', { query: ('?worker' satisfies string) });\n",
                'src/modules/Foo/repositories/cParenthesized.ts':
                    "export const p = import.meta.glob('./**/*Worker.ts', ({ query: '?worker' }));\n",
                'src/modules/Foo/repositories/dParenthesizedTemplate.ts':
                    'export const t = (name: string) => import((`./${name}?worker&inline`));\n',
                'src/modules/Foo/repositories/eSatisfiesOptions.ts':
                    "export const s = import.meta.glob('./**/*Worker.ts', { query: '?worker' } satisfies Record<string, unknown>);\n",
                'src/modules/Foo/repositories/fTypeAssertion.ts':
                    "export const t = import.meta.glob('./**/*Worker.ts', <{ query: string }>{ query: '?worker' });\n",
                'src/modules/Foo/useCases/parenthesizedPattern.ts':
                    "export const a = import.meta.glob(('../workers/*.ts'), { query: '?worker' });\n",
            },
            (repositoryRoot) => {
                expect(workerSpawnRowsOf(repositoryRoot)).toEqual([
                    {
                        type: 'worker-spawn',
                        from: 'src/modules/Foo/repositories/aAsConst.ts',
                        to: 'src/modules/Foo/repositories/**/*Worker.ts',
                    },
                    {
                        type: 'worker-spawn',
                        from: 'src/modules/Foo/repositories/bAssertedQuery.ts',
                        to: 'src/modules/Foo/repositories/**/*Worker.ts',
                    },
                    {
                        type: 'worker-spawn',
                        from: 'src/modules/Foo/repositories/cParenthesized.ts',
                        to: 'src/modules/Foo/repositories/**/*Worker.ts',
                    },
                    {
                        type: 'worker-spawn',
                        from: 'src/modules/Foo/repositories/dParenthesizedTemplate.ts',
                        to: nonLiteralWorkerTarget,
                    },
                    {
                        type: 'worker-spawn',
                        from: 'src/modules/Foo/repositories/eSatisfiesOptions.ts',
                        to: 'src/modules/Foo/repositories/**/*Worker.ts',
                    },
                    {
                        type: 'worker-spawn',
                        from: 'src/modules/Foo/repositories/fTypeAssertion.ts',
                        to: 'src/modules/Foo/repositories/**/*Worker.ts',
                    },
                ]);
            }
        );
    });

    it('should fail a template-literal dynamic import whose literal text carries a worker query', () => {
        withWorkerSpawnFixture(
            {
                'src/modules/Foo/repositories/templateInline.ts':
                    'export const load = (name: string) => import(`./${name}?worker&inline`);\n',
                'src/modules/Foo/repositories/templateShared.ts':
                    'export const share = (name: string) => import(`../workers/${name}?sharedworker`);\n',
            },
            (repositoryRoot) => {
                expect(workerSpawnRowsOf(repositoryRoot)).toEqual([
                    {
                        type: 'worker-spawn',
                        from: 'src/modules/Foo/repositories/templateInline.ts',
                        to: nonLiteralWorkerTarget,
                    },
                    {
                        type: 'worker-spawn',
                        from: 'src/modules/Foo/repositories/templateShared.ts',
                        to: nonLiteralWorkerTarget,
                    },
                ]);
            }
        );
    });

    it('should not count template-literal dynamic imports without a literal worker query', () => {
        withWorkerSpawnFixture(
            {
                'src/modules/Foo/repositories/url.ts':
                    'export const u = (name: string) => import(`./${name}?worker&url`);\n' +
                    'export const v = (name: string) => import(`./${name}?url&worker`);\n',
                'src/modules/Foo/repositories/lookalike.ts':
                    'export const l = (name: string) => import(`./${name}?workers`);\n' +
                    'export const m = (name: string) => import(`./${name}?myworker&inline`);\n' +
                    'export const n = (name: string) => import(`./${name}?work${name}er`);\n',
                'src/modules/Foo/repositories/plain.ts': 'export const p = (name: string) => import(`./${name}.ts`);\n',
                // The one counted spawn proves the scan itself runs.
                'src/modules/Foo/repositories/counted.ts':
                    'export const c = (name: string) => import(`./${name}?worker`);\n',
            },
            (repositoryRoot) => {
                expect(workerSpawnRowsOf(repositoryRoot).map(({ from }) => from)).toEqual([
                    'src/modules/Foo/repositories/counted.ts',
                ]);
            }
        );
    });

    it('should fail a Worker whose target is not a string literal', () => {
        withWorkerSpawnFixture(
            {
                'src/modules/Foo/repositories/variable.ts':
                    'export const v = (path: string) => new Worker(new URL(path, import.meta.url));\n',
                'src/modules/Foo/repositories/plainUrl.ts': "export const p = () => new Worker('/fooWorker.js');\n",
                'src/modules/Foo/repositories/noBase.ts':
                    "export const n = () => new Worker(new URL('../workers/a.ts'));\n",
            },
            (repositoryRoot) => {
                expect(workerSpawnRowsOf(repositoryRoot)).toEqual([
                    {
                        type: 'worker-spawn',
                        from: 'src/modules/Foo/repositories/noBase.ts',
                        to: nonLiteralWorkerTarget,
                    },
                    {
                        type: 'worker-spawn',
                        from: 'src/modules/Foo/repositories/plainUrl.ts',
                        to: nonLiteralWorkerTarget,
                    },
                    {
                        type: 'worker-spawn',
                        from: 'src/modules/Foo/repositories/variable.ts',
                        to: nonLiteralWorkerTarget,
                    },
                ]);
            }
        );
    });

    it('should leave a stale worker-spawn row once the spawn is removed', () => {
        withWorkerSpawnFixture(
            {
                'src/modules/Foo/repositories/startFoo.ts':
                    "export const s = () => new Worker(new URL('./fooWorker.ts', import.meta.url));\n",
            },
            (repositoryRoot) => {
                const known = workerSpawnRowsOf(repositoryRoot);
                expect(known).toHaveLength(1);

                rmSync(join(repositoryRoot, 'src/modules/Foo/repositories/startFoo.ts'));

                expect(compareRows({ current: workerSpawnRowsOf(repositoryRoot), known })).toEqual({
                    novel: [],
                    stale: known,
                });
            }
        );
    });

    it('should not count worklet processor URLs, unrelated constructors or non-production files as spawns', () => {
        withWorkerSpawnFixture(
            {
                'src/modules/Foo/engine/FooNode.ts':
                    "import url from '../worklets/fooProcessor.ts?worker&url';\nexport { url };\n",
                'src/modules/Foo/engine/Other.ts':
                    "export const o = () => new Date(new URL('./x.ts', import.meta.url));\n",
                'src/modules/Foo/repositories/__tests__/startFoo.spec.ts':
                    "export const s = () => new Worker(new URL('./fooWorker.ts', import.meta.url));\n",
                'src/modules/Foo/testing/fakeFoo.ts':
                    "export const t = () => new Worker(new URL('./fooWorker.ts', import.meta.url));\n",
                // The one counted spawn proves the scan itself runs.
                'src/modules/Foo/repositories/startFoo.ts':
                    "export const s = () => new Worker(new URL('./fooWorker.ts', import.meta.url));\n",
            },
            (repositoryRoot) => {
                expect(workerSpawnRowsOf(repositoryRoot).map(({ from }) => from)).toEqual([
                    'src/modules/Foo/repositories/startFoo.ts',
                ]);
            }
        );
    });

    it('should verify AGENTS.md and provider symlinks across all modules in src/modules', () => {
        const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
        const modulesDir = join(rootDir, 'src/modules');
        const moduleEntries = readdirSync(modulesDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
        const providerNames = ['CLAUDE.md', 'GEMINI.md', 'CODEX.md', 'KIMI.md', 'ZCODE.md'] as const;

        expect(moduleEntries.length).toBeGreaterThanOrEqual(50);

        for (const entry of moduleEntries) {
            const modulePath = join(modulesDir, entry.name);
            const agentsFile = join(modulePath, 'AGENTS.md');
            expect(existsSync(agentsFile), `${entry.name} is missing AGENTS.md`).toBe(true);

            for (const provider of providerNames) {
                const providerPath = join(modulePath, provider);
                expect(existsSync(providerPath), `${entry.name} is missing ${provider}`).toBe(true);
                const stat = lstatSync(providerPath);
                expect(stat.isSymbolicLink(), `${entry.name}/${provider} must be a symbolic link`).toBe(true);
                expect(readlinkSync(providerPath)).toBe('AGENTS.md');
            }
        }
    });
});

describe('runCruise', () => {
    const validCruiseJson = '{"modules":[],"summary":{"violations":[]}}';
    const validCruise = { modules: [], summary: { violations: [] } };

    it('reports signal and null status when child is signaled with no output', () => {
        expect(() =>
            runCruise(
                {},
                {
                    spawn: () => ({ status: null, signal: 'SIGKILL', stdout: '', stderr: '' }),
                }
            )
        ).toThrow('dependency-cruiser failed with signal SIGKILL (status null)');
    });

    it('reports signal, null status, and trimmed stderr when child is signaled with stderr', () => {
        expect(() =>
            runCruise(
                {},
                {
                    spawn: () => ({ status: null, signal: 'SIGTERM', stdout: '', stderr: 'terminated\n' }),
                }
            )
        ).toThrow('dependency-cruiser failed with signal SIGTERM (status null): terminated');
    });

    it('rejects a non-zero exit even when stdout contains valid JSON', () => {
        expect(() =>
            runCruise(
                {},
                {
                    spawn: () => ({ status: 1, signal: null, stdout: validCruiseJson, stderr: '' }),
                }
            )
        ).toThrow(`dependency-cruiser failed with status 1: ${validCruiseJson}`);
    });

    it('reports status and trimmed stderr when exiting non-zero with empty stdout', () => {
        expect(() =>
            runCruise(
                {},
                {
                    spawn: () => ({ status: 2, signal: null, stdout: '', stderr: 'bad config\n' }),
                }
            )
        ).toThrow('dependency-cruiser failed with status 2: bad config');
    });

    it('reports status alone when exiting non-zero with empty stdout and stderr', () => {
        expect(() =>
            runCruise(
                {},
                {
                    spawn: () => ({ status: 137, signal: null, stdout: '', stderr: '' }),
                }
            )
        ).toThrow(/^dependency-cruiser failed with status 137$/);
    });

    it('reports null status when both status and signal are null without error', () => {
        expect(() =>
            runCruise(
                {},
                {
                    spawn: () => ({ status: null, signal: null, stdout: '', stderr: '' }),
                }
            )
        ).toThrow('dependency-cruiser failed with status null');
    });

    it('rethrows the exact spawn error instance', () => {
        const spawnError = new Error('ENOENT');

        let thrown: unknown;
        try {
            runCruise(
                {},
                {
                    spawn: () => ({ error: spawnError, status: null, signal: null, stdout: '', stderr: '' }),
                }
            );
        } catch (error) {
            thrown = error;
        }

        expect(thrown).toBe(spawnError);
    });

    it('reports no JSON with status 0 when stdout and stderr are empty', () => {
        expect(() =>
            runCruise(
                {},
                {
                    spawn: () => ({ status: 0, signal: null, stdout: '', stderr: '' }),
                }
            )
        ).toThrow('dependency-cruiser produced no JSON (status 0)');
    });

    it('reports no JSON with status 0 and trimmed stderr when stdout has no JSON', () => {
        expect(() =>
            runCruise(
                {},
                {
                    spawn: () => ({ status: 0, signal: null, stdout: '', stderr: 'warning only\n' }),
                }
            )
        ).toThrow('dependency-cruiser produced no JSON (status 0): warning only');
    });

    it('parses JSON after prefix text when status is 0', () => {
        const result = runCruise(
            {},
            {
                spawn: () => ({ status: 0, signal: null, stdout: `note\n${validCruiseJson}`, stderr: '' }),
            }
        );

        expect(result).toEqual(validCruise);
    });

    it('passes expected args without config and with resolved config when status is 0 and stderr is whitespace', () => {
        const receivedArgs: Array<readonly string[]> = [];
        const configPath = 'scripts/boundaries/dependency-cruiser.types.cjs';
        const repoRoot = resolve(import.meta.dirname, '../..');

        const withoutConfig = runCruise(
            {},
            {
                spawn: (_command, args) => {
                    receivedArgs.push(args);
                    return { status: 0, signal: null, stdout: validCruiseJson, stderr: '   \n\t  ' };
                },
            }
        );
        const withConfig = runCruise(
            { config: configPath },
            {
                spawn: (_command, args) => {
                    receivedArgs.push(args);
                    return { status: 0, signal: null, stdout: validCruiseJson, stderr: '   \n' };
                },
            }
        );

        expect(withoutConfig).toEqual(validCruise);
        expect(withConfig).toEqual(validCruise);
        expect(receivedArgs).toEqual([
            ['src', '--output-type', 'json', '--no-cache'],
            ['src', '--config', resolve(repoRoot, configPath), '--output-type', 'json', '--no-cache'],
        ]);
    });

    it('handles undefined or null stdout and stderr without throwing TypeError', () => {
        expect(() =>
            runCruise(
                {},
                {
                    spawn: () => ({ status: 0, signal: null }),
                }
            )
        ).toThrow('dependency-cruiser produced no JSON (status 0)');

        expect(() =>
            runCruise(
                {},
                {
                    spawn: () => ({ status: 0, signal: null, stdout: null, stderr: null }),
                }
            )
        ).toThrow('dependency-cruiser produced no JSON (status 0)');
    });

    it('falls back to trimmed stdout when stderr is whitespace-only on non-zero exit', () => {
        expect(() =>
            runCruise(
                {},
                {
                    spawn: () => ({ status: 1, signal: null, stdout: 'crash detail\n', stderr: '   \n' }),
                }
            )
        ).toThrow('dependency-cruiser failed with status 1: crash detail');
    });

    it('truncates oversized error detail to 4096 characters with a suffix', () => {
        const longStdout = 'x'.repeat(4200);
        let thrown: unknown;
        try {
            runCruise(
                {},
                {
                    spawn: () => ({ status: 1, signal: null, stdout: longStdout, stderr: '' }),
                }
            );
        } catch (error) {
            thrown = error;
        }

        expect(thrown).toBeInstanceOf(Error);
        const message = (thrown as Error).message;
        expect(message).toContain('status 1');
        expect(message).toContain('x'.repeat(4096));
        expect(message).toContain('... [truncated 104 chars]');
        expect(message).not.toContain('x'.repeat(4097));
    });

    it('rejects a signaled exit even when status is 0 and stdout contains valid JSON', () => {
        expect(() =>
            runCruise(
                {},
                {
                    spawn: () => ({ status: 0, signal: 'SIGTERM', stdout: validCruiseJson, stderr: '' }),
                }
            )
        ).toThrow(`dependency-cruiser failed with signal SIGTERM (status 0): ${validCruiseJson}`);
    });

    it('parses valid JSON on status 0 even when stderr has warnings', () => {
        const result = runCruise(
            {},
            {
                spawn: () => ({ status: 0, signal: null, stdout: validCruiseJson, stderr: 'warning: something\n' }),
            }
        );

        expect(result).toEqual(validCruise);
    });
});

describe('repo-test boundary rules', () => {
    const repoTestRulesReporting = (from: string, to: string, dependencyTypes: string[]): string[] => {
        const pathRules = forbiddenRules(testConfig).filter(
            (rule): rule is IRegularForbiddenRuleType => 'from' in rule && 'to' in rule
        );
        return pathRules
            .filter((rule) => {
                if (rule.to.path === undefined) {
                    return false;
                }
                const groups = [rule.from.path ?? []]
                    .flat()
                    .map((pattern) => new RegExp(pattern).exec(from))
                    .find((match) => match !== null);
                if (!groups) {
                    return false;
                }
                const substitute = (pattern: string): RegExp =>
                    new RegExp(pattern.replaceAll(/\$(\d)/g, (_, index: string) => groups[Number(index)] ?? ''));
                const matchesAny = (patterns: string | string[] | undefined, path: string): boolean =>
                    [patterns ?? []].flat().some((pattern) => substitute(pattern).test(path));
                const { dependencyTypes: requiredTypes, dependencyTypesNot } = rule.to;
                return (
                    ![rule.from.pathNot ?? []].flat().some((pattern) => new RegExp(pattern).test(from)) &&
                    matchesAny(rule.to.path, to) &&
                    !matchesAny(rule.to.pathNot, to) &&
                    (requiredTypes === undefined || requiredTypes.some((type) => dependencyTypes.includes(type))) &&
                    !(dependencyTypesNot ?? []).some((type) => dependencyTypes.includes(type))
                );
            })
            .map((rule) => requiredString(rule.name));
    };

    it('configures gates.tests to cruise src, tests, and scripts/__tests__', () => {
        expect(gates.tests.roots).toEqual(['src', 'tests', 'scripts/__tests__']);
    });

    it('applies repo-tests-contract-only to tests/ and scripts-tests-contract-only to scripts/__tests__/ while excluding fixtures', () => {
        const deepTarget = 'src/modules/AudioEngine/models/RecordingRingChunk.ts';
        const barrelTarget = 'src/modules/AudioEngine/useCases/index.ts';

        for (const from of ['tests/e2e/sample.spec.ts', 'tests/production-e2e/sample.ts']) {
            expect(repoTestRulesReporting(from, deepTarget, ['local'])).toContain('repo-tests-contract-only');
            expect(repoTestRulesReporting(from, barrelTarget, ['local'])).not.toContain('repo-tests-contract-only');
        }

        for (const depTypes of [['local'], ['local', 'dynamic-import'], ['local', 'type-import']]) {
            expect(repoTestRulesReporting('scripts/__tests__/sample.spec.ts', deepTarget, depTypes)).toContain(
                'scripts-tests-contract-only'
            );
            expect(repoTestRulesReporting('scripts/__tests__/sample.spec.ts', barrelTarget, depTypes)).not.toContain(
                'scripts-tests-contract-only'
            );
        }

        expect(repoTestRulesReporting('tests/e2e/fixtures/hmrDisconnect/entry.js', deepTarget, ['local'])).toEqual([]);
    });

    it('scopes export-ogg-codecs-oracle-only and desktop-latency-readings-wire-parity-only to their exact targets', () => {
        const oggSpec = 'tests/e2e/exportOggCodecs.spec.ts';
        const latencySpec = 'scripts/__tests__/desktopLatencyReadings.spec.ts';

        expect(
            repoTestRulesReporting(oggSpec, 'src/modules/AudioRendering/workers/vendor/opus/opus-encode.js', ['local'])
        ).toEqual([]);
        expect(
            repoTestRulesReporting(oggSpec, 'src/modules/AudioRendering/workers/vendor/vorbis/ogg-encode.js', ['local'])
        ).toEqual([]);
        expect(
            repoTestRulesReporting(oggSpec, 'src/modules/AudioEngine/models/RecordingRingChunk.ts', ['local'])
        ).toContain('export-ogg-codecs-oracle-only');

        expect(
            repoTestRulesReporting(latencySpec, 'src/modules/AudioEngine/models/EngineRtDiagnostics.ts', ['local'])
        ).toEqual([]);
        for (const depTypes of [['local'], ['local', 'dynamic-import'], ['local', 'type-import']]) {
            expect(
                repoTestRulesReporting(latencySpec, 'src/modules/AudioEngine/models/RecordingRingChunk.ts', depTypes)
            ).toContain('desktop-latency-readings-wire-parity-only');
        }
    });

    it('flags deep static, dynamic, and type-import edges under tests/e2e/ and scripts/__tests__/ via cruise()', async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-tests-boundary-')));
        try {
            mkdirSync(join(root, 'src/modules/Foo/models'), { recursive: true });
            mkdirSync(join(root, 'src/modules/Foo/useCases'), { recursive: true });
            mkdirSync(join(root, 'tests/e2e'), { recursive: true });
            mkdirSync(join(root, 'scripts/__tests__'), { recursive: true });

            writeFixtureFiles(root, {
                'tsconfig.json': JSON.stringify({
                    compilerOptions: {
                        baseUrl: '.',
                        paths: { '#/*': ['src/*'] },
                        module: 'esnext',
                        moduleResolution: 'bundler',
                        target: 'esnext',
                    },
                    include: ['src/**/*', 'tests/**/*', 'scripts/__tests__/**/*'],
                }),
                'src/modules/Foo/models/Thing.ts': 'export type Thing = { id: string };\n',
                'src/modules/Foo/models/Other.ts': 'export type Other = { count: number };\n',
                'src/modules/Foo/useCases/run.ts': 'export const run = 1;\n',
                'src/modules/Foo/useCases/index.ts': "export { run } from './run';\n",
                'tests/e2e/sample.spec.ts': [
                    "import { run } from '#/modules/Foo/useCases';",
                    "import type { Thing } from '#/modules/Foo/models/Thing';",
                    'export const value = (thing: Thing) => [run, thing.id];',
                ],
                'scripts/__tests__/sample.spec.ts': [
                    "import { run } from '../../src/modules/Foo/useCases/run';",
                    "type DynamicType = import('../../src/modules/Foo/models/Other').Other;",
                    "export const loadThing = () => import('../../src/modules/Foo/models/Thing');",
                    'export const value = (other: DynamicType) => [run, other.count];',
                ],
            });

            const result = await cruise(['tests/e2e/sample.spec.ts', 'scripts/__tests__/sample.spec.ts'], {
                ...testConfig.options,
                baseDir: root,
                outputType: 'json',
                ruleSet: { forbidden: testConfig.forbidden },
                tsConfig: { fileName: join(root, 'tsconfig.json') },
                validate: true,
            });
            if (typeof result.output !== 'string') {
                throw new TypeError('Expected dependency-cruiser JSON');
            }
            const parsed: unknown = JSON.parse(result.output);
            if (
                typeof parsed !== 'object' ||
                parsed === null ||
                !('summary' in parsed) ||
                typeof parsed.summary !== 'object' ||
                parsed.summary === null ||
                !('violations' in parsed.summary) ||
                !Array.isArray(parsed.summary.violations)
            ) {
                throw new TypeError('Expected dependency-cruiser summary violations');
            }
            const violations = parsed.summary.violations
                .map((violation: unknown) => {
                    if (
                        typeof violation !== 'object' ||
                        violation === null ||
                        !('from' in violation) ||
                        typeof violation.from !== 'string' ||
                        !('to' in violation) ||
                        typeof violation.to !== 'string' ||
                        !('rule' in violation) ||
                        typeof violation.rule !== 'object' ||
                        violation.rule === null ||
                        !('name' in violation.rule) ||
                        typeof violation.rule.name !== 'string'
                    ) {
                        throw new TypeError('Expected dependency-cruiser violation entry');
                    }
                    return `${violation.rule.name}:${violation.from}->${violation.to}`;
                })
                .sort();

            expect(violations).toEqual([
                'repo-tests-contract-only:tests/e2e/sample.spec.ts->src/modules/Foo/models/Thing.ts',
                'scripts-tests-contract-only:scripts/__tests__/sample.spec.ts->src/modules/Foo/models/Other.ts',
                'scripts-tests-contract-only:scripts/__tests__/sample.spec.ts->src/modules/Foo/models/Thing.ts',
                'scripts-tests-contract-only:scripts/__tests__/sample.spec.ts->src/modules/Foo/useCases/run.ts',
            ]);
        } finally {
            rmSync(root, { force: true, recursive: true });
        }
    });
});

describe('boundariesEnvironment', () => {
    it('raises NODE_OPTIONS to --max-old-space-size=8192 when unset or whitespace and preserves unrelated flags', () => {
        const unsetSource: NodeJS.ProcessEnv = { FOO: 'bar' };
        const unsetResult = boundariesEnvironment(unsetSource, []);
        expect(unsetResult).toEqual({
            env: { FOO: 'bar', NODE_OPTIONS: '--max-old-space-size=8192' },
            raised: true,
        });
        expect(unsetSource).toEqual({ FOO: 'bar' });

        const blankSource: NodeJS.ProcessEnv = { NODE_OPTIONS: '   ' };
        const blankResult = boundariesEnvironment(blankSource, []);
        expect(blankResult).toEqual({
            env: { NODE_OPTIONS: '--max-old-space-size=8192' },
            raised: true,
        });
        expect(blankSource).toEqual({ NODE_OPTIONS: '   ' });

        const flaggedSource: NodeJS.ProcessEnv = { NODE_OPTIONS: '--enable-source-maps' };
        const flaggedResult = boundariesEnvironment(flaggedSource, []);
        expect(flaggedResult).toEqual({
            env: { NODE_OPTIONS: '--enable-source-maps --max-old-space-size=8192' },
            raised: true,
        });
        expect(flaggedSource).toEqual({ NODE_OPTIONS: '--enable-source-maps' });
    });

    it('raises NODE_OPTIONS when existing flags have zero or embedded heap substrings', () => {
        for (const value of [
            '--max-old-space-size=0',
            '--max_old_space_size 0',
            '--enable-source-maps --foo=--max-old-space-size=999',
        ]) {
            const source: NodeJS.ProcessEnv = { NODE_OPTIONS: value };
            const result = boundariesEnvironment(source, []);
            expect(result).toEqual({
                env: { NODE_OPTIONS: `${value} --max-old-space-size=8192` },
                raised: true,
            });
            expect(source).toEqual({ NODE_OPTIONS: value });
        }

        for (const execArgv of [
            ['--max-old-space-size=0'],
            ['--max-old-space-size', '0'],
            ['--foo=--max-old-space-size=999'],
            ['--import', 'tsx'],
        ]) {
            const source: NodeJS.ProcessEnv = { NODE_OPTIONS: '--enable-source-maps' };
            const result = boundariesEnvironment(source, execArgv);
            expect(result).toEqual({
                env: { NODE_OPTIONS: '--enable-source-maps --max-old-space-size=8192' },
                raised: true,
            });
            expect(source).toEqual({ NODE_OPTIONS: '--enable-source-maps' });
        }
    });

    it('defers to an ancestor NODE_OPTIONS ceiling without mutating source env', () => {
        for (const value of [
            '--max-old-space-size=2048',
            '--max_old_space_size 2048',
            '--max-old-space-size 2048',
            '--max_old_space_size=2048',
        ]) {
            const source: NodeJS.ProcessEnv = { NODE_OPTIONS: value };
            const result = boundariesEnvironment(source, []);
            expect(result).toEqual({ env: { NODE_OPTIONS: value }, raised: false });
            expect(result.env).not.toBe(source);
            expect(source).toEqual({ NODE_OPTIONS: value });
        }
    });

    it('defers to an explicit execArgv ceiling without altering NODE_OPTIONS', () => {
        for (const execArgv of [['--max-old-space-size=2048'], ['--max-old-space-size', '2048']]) {
            const source: NodeJS.ProcessEnv = { NODE_OPTIONS: '--enable-source-maps' };
            const result = boundariesEnvironment(source, execArgv);
            expect(result).toEqual({ env: { NODE_OPTIONS: '--enable-source-maps' }, raised: false });
            expect(result.env).not.toBe(source);
            expect(source).toEqual({ NODE_OPTIONS: '--enable-source-maps' });
        }
    });
});

describe('ensureHeapCeiling', () => {
    it('does not spawn or exit when NODE_OPTIONS already carries a positive heap ceiling', () => {
        const spawn = vi.fn(() => ({ status: 0, signal: null }));
        const exit = vi.fn(() => undefined);
        const kill = vi.fn(() => true);

        ensureHeapCeiling({
            env: { NODE_OPTIONS: '--max-old-space-size=4096' },
            execArgv: [],
            scriptPath: '/repo/scripts/check-dependency-boundaries.mjs',
            argv: ['--flag'],
            spawn,
            exit,
            kill,
        });

        expect(spawn).not.toHaveBeenCalled();
        expect(exit).not.toHaveBeenCalled();
        expect(kill).not.toHaveBeenCalled();
    });

    it('spawns once with raised NODE_OPTIONS and exits with child status or 1 on null outcome', () => {
        let spawnedEnv: NodeJS.ProcessEnv | undefined;
        const spawn = vi.fn(
            (_command: string, _args: readonly string[], options: { stdio: 'inherit'; env: NodeJS.ProcessEnv }) => {
                spawnedEnv = options.env;
                return { status: 2, signal: null };
            }
        );
        const exit = vi.fn(() => undefined);
        const kill = vi.fn(() => true);

        ensureHeapCeiling({
            env: { PATH: '/usr/bin' },
            execArgv: ['--enable-source-maps'],
            scriptPath: '/repo/scripts/check-dependency-boundaries.mjs',
            argv: ['--check'],
            spawn,
            exit,
            kill,
        });

        expect(spawn).toHaveBeenCalledTimes(1);
        expect(spawn).toHaveBeenCalledWith(
            process.execPath,
            ['--enable-source-maps', '/repo/scripts/check-dependency-boundaries.mjs', '--check'],
            {
                stdio: 'inherit',
                env: { PATH: '/usr/bin', NODE_OPTIONS: '--max-old-space-size=8192' },
            }
        );
        expect(boundariesEnvironment(spawnedEnv, ['--enable-source-maps']).raised).toBe(false);
        expect(exit).toHaveBeenCalledWith(2);
        expect(kill).not.toHaveBeenCalled();

        const nullSpawn = vi.fn(() => ({ status: null, signal: null }));
        const nullExit = vi.fn(() => undefined);
        ensureHeapCeiling({
            env: {},
            execArgv: [],
            scriptPath: '/repo/scripts/check-dependency-boundaries.mjs',
            argv: [],
            spawn: nullSpawn,
            exit: nullExit,
            kill,
        });
        expect(nullExit).toHaveBeenCalledWith(1);
    });

    it('logs the spawn error and exits with 1 when spawning fails', () => {
        const spawn = vi.fn(() => ({ error: new Error('spawn ENOENT'), status: null, signal: null }));
        const exit = vi.fn(() => undefined);
        const kill = vi.fn(() => true);
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

        try {
            ensureHeapCeiling({
                env: {},
                execArgv: [],
                scriptPath: '/repo/scripts/check-dependency-boundaries.mjs',
                argv: [],
                spawn,
                exit,
                kill,
            });
            expect(errorSpy).toHaveBeenCalledWith('spawn ENOENT');
            expect(exit).toHaveBeenCalledWith(1);
            expect(kill).not.toHaveBeenCalled();
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('forwards a child termination signal and exits with 1', () => {
        const spawn = vi.fn(() => ({ status: null, signal: 'SIGABRT' as const }));
        const exit = vi.fn(() => undefined);
        const kill = vi.fn(() => true);

        ensureHeapCeiling({
            env: {},
            execArgv: [],
            scriptPath: '/repo/scripts/check-dependency-boundaries.mjs',
            argv: [],
            spawn,
            exit,
            kill,
        });

        expect(kill).toHaveBeenCalledWith(process.pid, 'SIGABRT');
        expect(exit).toHaveBeenCalledWith(1);
    });
});

describe('retainWarningViolations', () => {
    it('keeps only warning-severity violations and drops modules and error-severity violations', () => {
        const warning = {
            type: 'local',
            from: 'src/orphan.ts',
            to: 'src/orphan.ts',
            rule: { severity: 'warn', name: 'no-orphans' },
        };
        const error = {
            type: 'local',
            from: 'src/a.ts',
            to: 'src/b.ts',
            rule: { severity: 'error', name: 'not-to-unresolvable' },
        };
        const retained = retainWarningViolations({
            modules: [{ source: 'src/orphan.ts', dependencies: [] }],
            summary: { violations: [warning, error] },
        });

        expect(retained).toEqual({ summary: { violations: [warning] } });
        expect('modules' in retained).toBe(false);
    });

    it('returns empty violations for null, undefined, and cruises without summary.violations', () => {
        expect(retainWarningViolations(null)).toEqual({ summary: { violations: [] } });
        expect(retainWarningViolations(undefined)).toEqual({ summary: { violations: [] } });
        expect(retainWarningViolations({})).toEqual({ summary: { violations: [] } });
        expect(retainWarningViolations({ summary: {} })).toEqual({ summary: { violations: [] } });
    });
});
