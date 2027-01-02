import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
    EXISTING_RUNNER_EXCLUDED_UNIT_SPECS,
    openAffectedUnitGraph,
    readAffectedUnitEngineVersions,
    type AffectedUnitGraph,
} from '../prAffectedUnitGraph';
import { buildAffectedUnitPlan } from '../prAffectedUnitPlan';

const ALIAS_SPEC = 'src/specs/alias.spec.ts';
const BARREL_SPEC = 'src/specs/barrel.spec.ts';
const DYNAMIC_SPEC = 'src/specs/dynamic.spec.ts';
const GLOB_SPEC = 'src/specs/glob.spec.ts';
const MOCK_SPEC = 'src/specs/mock.spec.ts';
const TYPE_ONLY_SPEC = 'src/specs/typeOnly.spec.ts';
const BASELINE_SPEC = 'src/specs/unmockedBaseline.spec.ts';
const PUBLIC_ASSET_SPEC = 'src/specs/publicAsset.spec.ts';
const SCRIPTS_HELPER_SPEC = 'scripts/__tests__/helperTarget.spec.ts';
const EXCLUDED_SPEC = 'src/modules/Arrangement/stores/__tests__/deviceWriteBoundaryClosure.spec.ts';
const SCRIPTS_EXCLUDED_RELEASE_SPEC = 'scripts/__tests__/releaseProof.spec.ts';
const SCRIPTS_EXCLUDED_DELIVERY_SPEC = 'scripts/__tests__/agentDeliveryScripts.spec.ts';
const PUBLIC_ASSET = 'public/wasm/daw-dsp/daw_dsp.js';
const STYLESHEET_SPEC = 'src/specs/stylesheet.spec.ts';
const DEVICE_CARD_SPEC =
    'src/modules/ContentBrowser/presentations/components/Sidebar/__tests__/deviceCardContrast.spec.ts';
const STYLESHEET_INPUTS = ['src/styles/tokens.css', 'src/styles/tokens/theme.css'];
const ACTUAL_STYLESHEET_FILES = [
    'src/styles/testing/readStylesheet.ts',
    'src/styles/testing/themeTokens.ts',
    DEVICE_CARD_SPEC,
];
const ELIGIBLE_SPECS = [
    ALIAS_SPEC,
    BARREL_SPEC,
    DYNAMIC_SPEC,
    GLOB_SPEC,
    MOCK_SPEC,
    TYPE_ONLY_SPEC,
    BASELINE_SPEC,
    PUBLIC_ASSET_SPEC,
    SCRIPTS_HELPER_SPEC,
    STYLESHEET_SPEC,
    DEVICE_CARD_SPEC,
].sort();

const FIXTURE_FILES: Record<string, string> = {
    'vite.config.mjs': [
        "import { fileURLToPath } from 'node:url';",
        "import { fixtureHelper } from './scripts/configHelper.ts';",
        'export default {',
        "    resolve: { alias: [{ find: '#', replacement: fileURLToPath(new URL('./src', import.meta.url)) }] },",
        '    test: {',
        '        globals: fixtureHelper === 1,',
        "        environment: 'node',",
        "        include: ['src/**/*.spec.ts', 'scripts/**/*.spec.ts', 'electron/**/*.spec.ts', '.agents/**/*.spec.ts'],",
        '        watch: false,',
        '    },',
        '};',
        '',
    ].join('\n'),
    'scripts/configHelper.ts': [
        "import { fixtureConfigLeaf } from './configLeaf.ts';",
        'export const fixtureHelper = fixtureConfigLeaf;',
        '',
    ].join('\n'),
    'scripts/configLeaf.ts': 'export const fixtureConfigLeaf = 1;\n',
    'src/aliasTarget.ts': 'export const aliasValue = 1;\n',
    'src/internal/leaf.ts': 'export const leaf = 2;\n',
    'src/leafTypes.ts': 'export type LeafShape = { leaf: number };\n',
    'src/barrel.ts': "export { leaf } from './internal/leaf';\nexport type { LeafShape } from './leafTypes';\n",
    'src/dynamicTarget.ts': 'export const dynamicValue = 3;\n',
    'src/typeOnly.ts': 'export const runtimeValue = 4;\nexport type Shape = { value: number };\n',
    'src/globbed/hit.ts': 'export const globHit = 4;\n',
    'src/mocked.ts': 'export const mockedValue = 5;\n',
    'src/mockedConsumer.ts': "import { mockedValue } from './mocked';\nexport const usedValue = mockedValue;\n",
    'src/other.ts': 'export const otherValue = 6;\n',
    'src/unreferenced.ts': 'export const unreferenced = 7;\n',
    'src/styles/tokens.css': "@import './tokens/theme.css';\n",
    'src/styles/tokens/theme.css': '@theme { --color-example: #ffffff; }\n:root.light { --color-example: #000000; }\n',
    'src/styles/unreferenced.css': ':root { --unused: 1; }\n',
    'src/components/daw/rowState.ts': "export const FOCUS_ROW_CLASS_NAME = '';\n",
    'src/modules/ContentBrowser/presentations/components/Sidebar/InstrumentCard.ts':
        "export const CARD_FOCUS_BAND_CLASS_NAME = '';\n",
    'src/modules/ContentBrowser/presentations/components/Sidebar/deviceArt.ts': 'export type DeviceArtId = string;\n',
    [STYLESHEET_SPEC]: [
        "import { readStylesheet } from '../styles/testing/readStylesheet';",
        "it('reads a stylesheet', () => { expect(readStylesheet('src/styles/tokens.css')).toContain('--color-example'); });",
        '',
    ].join('\n'),
    [ALIAS_SPEC]: [
        "import { aliasValue } from '#/aliasTarget';",
        "it('resolves the configured alias', () => { expect(aliasValue).toBe(1); });",
        '',
    ].join('\n'),
    [BARREL_SPEC]: [
        "import { leaf } from '../barrel';",
        "it('reads through the re-export chain', () => { expect(leaf).toBe(2); });",
        '',
    ].join('\n'),
    [DYNAMIC_SPEC]: [
        "it('loads a literal dynamic import', async () => {",
        "    const loaded = await import('../dynamicTarget');",
        '    expect(loaded.dynamicValue).toBe(3);',
        '});',
        '',
    ].join('\n'),
    [GLOB_SPEC]: [
        "const loaders = import.meta.glob('../globbed/*.ts');",
        "it('expands import.meta.glob', async () => {",
        "    expect(Object.keys(loaders)).toEqual(['../globbed/hit.ts']);",
        "    const loaded = await loaders['../globbed/hit.ts']!();",
        '    expect((loaded as { globHit: number }).globHit).toBe(4);',
        '});',
        '',
    ].join('\n'),
    [MOCK_SPEC]: [
        "vi.mock('../mocked', () => ({ mockedValue: 5 }));",
        "import { usedValue } from '../mockedConsumer';",
        "it('observes the mocked module', () => { expect(usedValue).toBe(5); });",
        '',
    ].join('\n'),
    [TYPE_ONLY_SPEC]: [
        "import type { Shape } from '../typeOnly';",
        "it('erases a type-only import', () => {",
        '    const shape: Shape = { value: 4 };',
        '    expect(shape.value).toBe(4);',
        '});',
        '',
    ].join('\n'),
    [BASELINE_SPEC]: [
        "import { otherValue } from '../other';",
        "it('imports an unrelated baseline module', () => { expect(otherValue).toBe(6); });",
        '',
    ].join('\n'),
    [PUBLIC_ASSET]: 'export const dawDspValue = 8;\n',
    [PUBLIC_ASSET_SPEC]: [
        "import { dawDspValue } from '../../public/wasm/daw-dsp/daw_dsp.js';",
        "it('imports a public asset', () => { expect(dawDspValue).toBe(8); });",
        '',
    ].join('\n'),
    [EXCLUDED_SPEC]: "it('is owned by the existing static runner', () => { expect(1).toBe(1); });\n",
    [SCRIPTS_EXCLUDED_RELEASE_SPEC]: "it('is owned by the existing static runner', () => { expect(1).toBe(1); });\n",
    [SCRIPTS_EXCLUDED_DELIVERY_SPEC]: "it('is owned by the existing static runner', () => { expect(1).toBe(1); });\n",
    'scripts/helperTarget.ts': 'export const helperTargetValue = 9;\n',
    [SCRIPTS_HELPER_SPEC]: [
        "import { helperTargetValue } from '../helperTarget';",
        "it('imports a scripts helper', () => { expect(helperTargetValue).toBe(9); });",
        '',
    ].join('\n'),
    'electron/decoy.spec.ts': [
        "import { aliasValue } from '../src/aliasTarget';",
        "it('is a non-v1 electron decoy', () => { expect(aliasValue).toBe(1); });",
        '',
    ].join('\n'),
    '.agents/decoy.spec.ts': [
        "import { aliasValue } from '../src/aliasTarget';",
        "it('is a non-v1 agent-tree decoy', () => { expect(aliasValue).toBe(1); });",
        '',
    ].join('\n'),
};

const folders: string[] = [];

function writeFileMap(root: string, fileMap: Record<string, string>): void {
    for (const [path, source] of Object.entries(fileMap)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), source);
    }
}

function writeFixture(root: string): void {
    writeFileMap(root, FIXTURE_FILES);
    for (const path of ACTUAL_STYLESHEET_FILES) {
        const source = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../..', path), 'utf8');
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), source);
    }
}

describe('affected unit graph adapter', () => {
    let root = '';
    let graph: AffectedUnitGraph | undefined;

    beforeAll(async () => {
        root = mkdtempSync(join(tmpdir(), 'pr-affected-unit-graph-'));
        folders.push(root);
        writeFixture(root);
        graph = await openAffectedUnitGraph(root);
    }, 120_000);

    afterAll(async () => {
        if (graph !== undefined) {
            await graph.close();
        }
        for (const folder of folders.splice(0)) {
            rmSync(folder, { recursive: true, force: true });
        }
    }, 30_000);

    function activeGraph(): AffectedUnitGraph {
        if (graph === undefined) {
            throw new Error('graph fixture is not initialized');
        }
        return graph;
    }

    it('collects src and scripts unit specs, excludes runner-excluded specs, and records engine versions', () => {
        const current = activeGraph();
        expect(current.totalUnitSpecs).toBe(ELIGIBLE_SPECS.length);
        expect(current.unitSpecs).toEqual(ELIGIBLE_SPECS);
        expect(EXISTING_RUNNER_EXCLUDED_UNIT_SPECS).toEqual(
            expect.arrayContaining([EXCLUDED_SPEC, SCRIPTS_EXCLUDED_RELEASE_SPEC, SCRIPTS_EXCLUDED_DELIVERY_SPEC])
        );
        expect(current.unitSpecs).toContain(SCRIPTS_HELPER_SPEC);
        expect(current.unitSpecs).not.toContain(EXCLUDED_SPEC);
        expect(current.unitSpecs).not.toContain(SCRIPTS_EXCLUDED_RELEASE_SPEC);
        expect(current.unitSpecs).not.toContain(SCRIPTS_EXCLUDED_DELIVERY_SPEC);
        expect(current.unitSpecs.some((path) => path.startsWith('electron/'))).toBe(false);
        expect(current.unitSpecs.some((path) => path.startsWith('.agents/'))).toBe(false);
        expect(current.engineVersions).toEqual(readAffectedUnitEngineVersions());
    });

    it('keeps excluded and non-selectable decoy specs out of selection and the dependency index', async () => {
        const current = activeGraph();
        const selection = await current.selectAffected(['src/aliasTarget.ts']);
        for (const decoy of [
            EXCLUDED_SPEC,
            SCRIPTS_EXCLUDED_RELEASE_SPEC,
            SCRIPTS_EXCLUDED_DELIVERY_SPEC,
            'electron/decoy.spec.ts',
            '.agents/decoy.spec.ts',
        ]) {
            expect(selection.selectedSpecs).not.toContain(decoy);
            expect(selection.dependencyIndex).not.toContain(decoy);
        }
    }, 30_000);

    it('selects a scripts/__tests__/ spec when a scripts/ module it imports changes and leaves unrelated specs out', async () => {
        const current = activeGraph();
        const selection = await current.selectAffected(['scripts/helperTarget.ts']);
        expect(selection.selectedSpecs).toEqual([SCRIPTS_HELPER_SPEC]);
        expect(selection.dependencyIndex).toContain('scripts/helperTarget.ts');
        expect(selection.selectedSpecs).not.toContain(BASELINE_SPEC);
        expect(selection.selectedSpecs).not.toContain(ALIAS_SPEC);
    }, 30_000);

    it('selects alias and barrel dependents and indexes their resolved runtime dependencies', async () => {
        const current = activeGraph();
        const alias = await current.selectAffected(['src/aliasTarget.ts']);
        expect(alias.selectedSpecs).toEqual([ALIAS_SPEC]);
        expect(alias.dependencyIndex).toContain('src/aliasTarget.ts');

        const leaf = await current.selectAffected(['src/internal/leaf.ts']);
        expect(leaf.selectedSpecs).toEqual([BARREL_SPEC]);
        expect(leaf.dependencyIndex).toEqual(expect.arrayContaining(['src/barrel.ts', 'src/internal/leaf.ts']));

        const barrel = await current.selectAffected(['src/barrel.ts']);
        expect(barrel.selectedSpecs).toEqual([BARREL_SPEC]);
        expect(barrel.dependencyIndex).toContain('src/barrel.ts');

        const combined = await current.selectAffected(['src/aliasTarget.ts', 'src/internal/leaf.ts']);
        expect(combined.selectedSpecs).toEqual([ALIAS_SPEC, BARREL_SPEC]);
        expect(combined.dependencyIndex).toEqual(
            expect.arrayContaining(['src/aliasTarget.ts', 'src/barrel.ts', 'src/internal/leaf.ts'])
        );

        const self = await current.selectAffected([ALIAS_SPEC]);
        expect(self.selectedSpecs).toEqual([ALIAS_SPEC]);
        expect(self.dependencyIndex).toContain(ALIAS_SPEC);

        for (const selection of [alias, leaf, barrel, combined, self]) {
            expect(selection.selectedSpecs).toEqual([...selection.selectedSpecs].sort());
            expect(selection.dependencyIndex).toEqual([...selection.dependencyIndex].sort());
            expect(
                selection.dependencyIndex.every((path) => !path.startsWith('/') && !path.split('/').includes('..'))
            ).toBe(true);
        }
    }, 60_000);

    it('selects dependents through a symlinked checkout root', async () => {
        const linkParent = mkdtempSync(join(tmpdir(), 'pr-affected-unit-graph-link-'));
        folders.push(linkParent);
        const linkedRoot = join(linkParent, 'checkout');
        symlinkSync(root, linkedRoot, 'dir');

        const linkedGraph = await openAffectedUnitGraph(linkedRoot);
        try {
            const alias = await linkedGraph.selectAffected(['src/aliasTarget.ts']);
            expect(alias.selectedSpecs).toEqual([ALIAS_SPEC]);
            expect(alias.dependencyIndex).toContain('src/aliasTarget.ts');

            const combined = await linkedGraph.selectAffected(['src/aliasTarget.ts', 'src/internal/leaf.ts']);
            expect(combined.selectedSpecs).toEqual([ALIAS_SPEC, BARREL_SPEC]);
            expect(combined.dependencyIndex).toEqual(
                expect.arrayContaining(['src/aliasTarget.ts', 'src/barrel.ts', 'src/internal/leaf.ts'])
            );

            const unreferenced = await linkedGraph.selectAffected(['src/unreferenced.ts']);
            expect(unreferenced.selectedSpecs).toEqual([]);
            expect(unreferenced.dependencyIndex).not.toContain('src/unreferenced.ts');
        } finally {
            await linkedGraph.close();
        }
    }, 60_000);

    it('selects literal dynamic imports and import.meta.glob expansions', async () => {
        const current = activeGraph();
        const dynamic = await current.selectAffected(['src/dynamicTarget.ts']);
        expect(dynamic.selectedSpecs).toEqual([DYNAMIC_SPEC]);
        expect(dynamic.dependencyIndex).toContain('src/dynamicTarget.ts');

        const glob = await current.selectAffected(['src/globbed/hit.ts']);
        expect(glob.selectedSpecs).toEqual([GLOB_SPEC]);
        expect(glob.dependencyIndex).toContain('src/globbed/hit.ts');
    }, 30_000);

    it('does not index or select type-only edges and prunes a mocked module target', async () => {
        const current = activeGraph();
        const typeOnly = await current.selectAffected(['src/typeOnly.ts']);
        expect(typeOnly.selectedSpecs).toEqual([]);
        expect(typeOnly.dependencyIndex).not.toContain('src/typeOnly.ts');

        const leafTypes = await current.selectAffected(['src/leafTypes.ts']);
        expect(leafTypes.selectedSpecs).toEqual([]);
        expect(leafTypes.dependencyIndex).not.toContain('src/leafTypes.ts');

        const mocked = await current.selectAffected(['src/mocked.ts']);
        expect(mocked.selectedSpecs).toEqual([]);
        expect(mocked.dependencyIndex).not.toContain('src/mocked.ts');

        const consumer = await current.selectAffected(['src/mockedConsumer.ts']);
        expect(consumer.selectedSpecs).toEqual([MOCK_SPEC]);
        expect(consumer.dependencyIndex).toContain('src/mockedConsumer.ts');
        expect(consumer.dependencyIndex).not.toContain('src/mocked.ts');

        const changedSpec = await current.selectAffected([TYPE_ONLY_SPEC]);
        expect(changedSpec.selectedSpecs).toEqual([TYPE_ONLY_SPEC]);
        expect(changedSpec.dependencyIndex).toContain(TYPE_ONLY_SPEC);
    }, 30_000);

    it('records resolved Vite config dependencies including transitive imports', () => {
        const current = activeGraph();
        expect(current.configDependencies).toEqual(
            expect.arrayContaining(['vite.config.mjs', 'scripts/configHelper.ts', 'scripts/configLeaf.ts'])
        );
        expect(current.configDependencies).toEqual([...current.configDependencies].sort());
        expect(
            current.configDependencies.every((path) => !path.startsWith('/') && !path.split('/').includes('..'))
        ).toBe(true);
    });

    it('selects a spec importing a public asset and plans that non-src path as affected', async () => {
        const current = activeGraph();
        const selection = await current.selectAffected([PUBLIC_ASSET]);
        expect(selection.selectedSpecs).toEqual([PUBLIC_ASSET_SPEC]);
        expect(selection.dependencyIndex).toContain(PUBLIC_ASSET);
        const plan = await buildAffectedUnitPlan(
            {
                base: 'a'.repeat(40),
                head: 'b'.repeat(40),
                checkout: 'b'.repeat(40),
                changes: [{ path: PUBLIC_ASSET, status: 'M' }],
                diffSummary: [],
            },
            current
        );
        expect(plan.outcome).toBe('affected');
        expect(plan.selectedSpecs).toEqual([PUBLIC_ASSET_SPEC]);
        expect(plan.affectedCount).toBe(1);
        expect(plan.reasons).toContainEqual({ code: 'graph-affected', path: PUBLIC_ASSET });
    }, 30_000);

    it('selects direct and transitive stylesheet readers for entries and partials', async () => {
        const current = activeGraph();
        for (const path of STYLESHEET_INPUTS) {
            const selection = await current.selectAffected([path]);
            expect(selection.selectedSpecs).toEqual([DEVICE_CARD_SPEC, STYLESHEET_SPEC].sort());
            expect(selection.dependencyIndex).toEqual(
                expect.arrayContaining(['src/styles/testing/readStylesheet.ts', 'src/styles/testing/themeTokens.ts'])
            );
            expect(selection.dependencyIndex).not.toContain(path);
            expect(selection.selectedSpecs).not.toContain(BASELINE_SPEC);
            const plan = await buildAffectedUnitPlan(
                {
                    base: 'a'.repeat(40),
                    head: 'b'.repeat(40),
                    checkout: 'b'.repeat(40),
                    changes: [{ path, status: 'M' }],
                    diffSummary: [],
                },
                current
            );
            expect(plan.outcome).toBe('partial');
            expect(plan.selectedSpecs).toEqual([DEVICE_CARD_SPEC, STYLESHEET_SPEC].sort());
            expect(plan.reasons).toContainEqual({ code: 'no-covering-spec', path });
        }
        const combined = await current.selectAffected([...STYLESHEET_INPUTS, 'src/styles/testing/readStylesheet.ts']);
        expect(combined.selectedSpecs).toEqual([DEVICE_CARD_SPEC, STYLESHEET_SPEC].sort());
        expect(combined.dependencyIndex).toEqual([...new Set(combined.dependencyIndex)].sort());
        const unrelated = await current.selectAffected(['src/other.ts']);
        expect(unrelated.selectedSpecs).toEqual([BASELINE_SPEC]);
    }, 60_000);

    it('reports uncovered stylesheets alongside resolved source dependencies', async () => {
        const current = activeGraph();
        const paths = ['src/other.ts', 'src/styles/tokens/theme.css', 'src/styles/unreferenced.css'];
        const selection = await current.selectAffected(paths);
        expect(selection.selectedSpecs).toEqual([BASELINE_SPEC, DEVICE_CARD_SPEC, STYLESHEET_SPEC].sort());
        expect(selection.dependencyIndex).toContain('src/other.ts');
        expect(selection.dependencyIndex).not.toContain('src/styles/unreferenced.css');
        const plan = await buildAffectedUnitPlan(
            {
                base: 'a'.repeat(40),
                head: 'b'.repeat(40),
                checkout: 'b'.repeat(40),
                changes: paths.map((path) => ({ path, status: 'M' })),
                diffSummary: [],
            },
            current
        );
        expect(plan.outcome).toBe('partial');
        expect(plan.selectedSpecs).toEqual(selection.selectedSpecs);
        expect(plan.reasons).toContainEqual({ code: 'graph-affected', path: 'src/other.ts' });
        expect(plan.reasons).toContainEqual({ code: 'no-covering-spec', path: 'src/styles/unreferenced.css' });
    }, 60_000);

    it('selects and shards all >400 specs without cutting on a mixed stylesheet change', async () => {
        const current = activeGraph();
        const extraSpecs = Array.from({ length: 401 }, (_, index) => `src/specs/extra-${index}.spec.ts`);
        const broadGraph: AffectedUnitGraph = {
            ...current,
            totalUnitSpecs: current.totalUnitSpecs + extraSpecs.length,
            selectAffected: async (paths) => {
                const selection = await current.selectAffected(paths);
                return { ...selection, selectedSpecs: [...selection.selectedSpecs, ...extraSpecs] };
            },
        };
        const plan = await buildAffectedUnitPlan(
            {
                base: 'a'.repeat(40),
                head: 'b'.repeat(40),
                checkout: 'b'.repeat(40),
                changes: [
                    { path: 'src/styles/tokens.css', status: 'M' },
                    { path: 'src/other.ts', status: 'M' },
                ],
                diffSummary: [],
            },
            broadGraph
        );
        expect(plan.outcome).toBe('partial');
        expect(plan.affectedCount).toBe(extraSpecs.length + 3);
        expect(plan.selectedCount).toBe(extraSpecs.length + 3);
        expect(plan.shards.length).toBeGreaterThan(1);
        expect(plan.reasons).toContainEqual({ code: 'no-covering-spec', path: 'src/styles/tokens.css' });
    }, 60_000);

    it('returns an empty set for an unreferenced source and a filtered-out excluded spec', async () => {
        const current = activeGraph();
        const unreferenced = await current.selectAffected(['src/unreferenced.ts']);
        expect(unreferenced.selectedSpecs).toEqual([]);
        expect(unreferenced.dependencyIndex).not.toContain('src/unreferenced.ts');

        for (const excludedSpec of [EXCLUDED_SPEC, SCRIPTS_EXCLUDED_RELEASE_SPEC, SCRIPTS_EXCLUDED_DELIVERY_SPEC]) {
            const excluded = await current.selectAffected([excludedSpec]);
            expect(excluded.selectedSpecs).toEqual([]);
            expect(excluded.dependencyIndex).not.toContain(excludedSpec);
        }

        const other = await current.selectAffected(['src/other.ts']);
        expect(other.selectedSpecs).toEqual([BASELINE_SPEC]);
        expect(other.dependencyIndex).toContain('src/other.ts');
    }, 30_000);

    it('returns an empty selection for no changed paths', async () => {
        const current = activeGraph();
        await expect(current.selectAffected([])).resolves.toEqual({
            selectedSpecs: [],
            dependencyIndex: [],
        });
    }, 30_000);

    it('fails closed when the exact v1 spec filters would also match a non-v1 lookalike', async () => {
        const lookalikeRoot = mkdtempSync(join(tmpdir(), 'pr-affected-unit-graph-lookalike-'));
        folders.push(lookalikeRoot);
        writeFileSync(
            join(lookalikeRoot, 'vite.config.mjs'),
            [
                'export default {',
                '    test: {',
                '        globals: true,',
                "        include: ['src/**/*.spec.ts', 'electron/**/*.spec.ts'],",
                "        environment: 'node',",
                '        watch: false,',
                '    },',
                '};',
                '',
            ].join('\n')
        );
        for (const spec of ['src/lookalike.spec.ts', 'electron/src/lookalike.spec.ts']) {
            mkdirSync(dirname(join(lookalikeRoot, spec)), { recursive: true });
            writeFileSync(join(lookalikeRoot, spec), "it('runs', () => { expect(1).toBe(1); });\n");
        }

        const lookalikeGraph = await openAffectedUnitGraph(lookalikeRoot);
        try {
            await expect(lookalikeGraph.selectAffected(['src/lookalike.spec.ts'])).rejects.toThrow(
                'spec filters matched 2 specs; expected 1 collected v1 specs'
            );
        } finally {
            await lookalikeGraph.close();
        }
    }, 60_000);
});

describe('symbol-aware barrel pruning', () => {
    const sp = (name: string): string => `src/specs/${name}.spec.ts`;
    const viteCfg = 'export default { test: { globals: true, environment: "node", include: ["src/**/*.spec.ts"] } };\n';
    const barrelFolders: string[] = [];
    const makeDir = (fileMap: Record<string, string>): string => {
        const dir = mkdtempSync(join(tmpdir(), 'pr-affected-barrel-pruning-'));
        barrelFolders.push(dir);
        writeFileMap(dir, fileMap);
        return dir;
    };
    const spec = (body: string, expr = '1'): string => `${body}\nit('ok', () => { expect(${expr}).toBeTruthy(); });\n`;
    const mockSrc = "vi.mock('../index', async (i) => ({ ...(await i()) }));\nimport { b } from '../index';";
    let barrelGraph: AffectedUnitGraph | undefined;

    beforeAll(async () => {
        barrelGraph = await openAffectedUnitGraph(
            makeDir({
                'vite.config.mjs': viteCfg,
                'src/leafA.ts': 'export const a = 1;\n',
                'src/leafB.ts': 'export const b = 2;\n',
                'src/subBarrel.ts': "export { a as x } from './leafA';\nexport { b } from './leafB';\n",
                'src/index.ts': "export { x, b } from './subBarrel';\n",
                'src/starBarrel.ts': "export * from './leafA';\nexport { b } from './leafB';\n",
                'src/nonPureBarrel.ts': "console.log(1);\nexport { a } from './leafA';\nexport { b } from './leafB';\n",
                'src/intermediateA.ts': "import { x } from './index';\nexport const ix = x;\n",
                'src/intermediateB.ts': "import { b } from './index';\nexport const ib = b;\n",
                [sp('directA')]: spec("import { x } from '../subBarrel';", 'x'),
                [sp('aliasedA')]: spec("import { x as y } from '../index';", 'y'),
                [sp('transA')]: spec("import { ix } from '../intermediateA';", 'ix'),
                [sp('transB')]: spec("import { ib } from '../intermediateB';", 'ib'),
                [sp('specB')]: spec("import { b } from '../index';", 'b'),
                [sp('starA')]: spec("import { a } from '../starBarrel';", 'a'),
                [sp('starB')]: spec("import { b } from '../starBarrel';", 'b'),
                [sp('ns')]: spec("import * as ns from '../index';", 'ns.b'),
                [sp('dynamic')]: spec("import { b } from '../index';\nvoid import('../index');", 'b'),
                [sp('sideEffect')]: spec("import '../index';"),
                [sp('mock')]: spec(mockSrc, 'b'),
                [sp('nonPure')]: spec("import { b } from '../nonPureBarrel';", 'b'),
            })
        );
    }, 120_000);

    afterAll(async () => {
        await barrelGraph?.close();
        for (const folder of barrelFolders.splice(0)) {
            rmSync(folder, { recursive: true, force: true });
        }
    }, 30_000);

    it('prunes unaffected barrel consumers while retaining direct, transitive, and fail-closed specs', async () => {
        if (barrelGraph === undefined) {
            throw new Error('barrelGraph is not initialized');
        }
        const leafNames = ['aliasedA', 'directA', 'dynamic', 'mock', 'nonPure', 'ns', 'sideEffect', 'starA', 'transA'];
        expect((await barrelGraph.selectAffected(['src/leafA.ts'])).selectedSpecs).toEqual(leafNames.map(sp));
        const idxNames = ['aliasedA', 'dynamic', 'mock', 'ns', 'sideEffect', 'specB', 'transA', 'transB'];
        expect((await barrelGraph.selectAffected(['src/index.ts'])).selectedSpecs).toEqual(idxNames.map(sp));
    }, 60_000);

    it('retains barrel consumers fail-closed when the barrel file is deleted', async () => {
        const deletedRoot = makeDir({
            'vite.config.mjs': viteCfg,
            'src/leafA.ts': 'export const a = 1;\n',
            'src/index.ts': "export { a } from './leafA';\n",
            [sp('consumer')]: spec("import { a } from '../index';", 'a'),
            [sp('unrelated')]: spec(''),
        });
        const deletedGraph = await openAffectedUnitGraph(deletedRoot);
        try {
            rmSync(join(deletedRoot, 'src/index.ts'));
            expect((await deletedGraph.selectAffected(['src/index.ts'])).selectedSpecs).toEqual([sp('consumer')]);
        } finally {
            await deletedGraph.close();
        }
    }, 60_000);
});
